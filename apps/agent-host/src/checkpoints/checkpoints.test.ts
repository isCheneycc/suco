import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Command } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { HEAD_STATE_ABSENT } from "../git/headState.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { captureHandler } from "./capture.ts";
import { CheckpointUnavailable, Checkpoints, endCheckpoint } from "./checkpoints.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = makeTempDir("suco-ckpt-");
  dirs.push(dir);
  return dir;
};
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
const write = (dir: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");
const checkpoints = () =>
  new Checkpoints({
    supervisor: new ProcessSupervisor(openDatabase(":memory:"), () => {}),
    log: () => {},
  });

function repo(): string {
  const dir = temp();
  git(dir, "init", "-q");
  write(dir, { ".gitignore": "*.log\n", "a.txt": "a1", "sub/s.txt": "s1" });
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

async function extractTargets(c: Checkpoints, plan: Awaited<ReturnType<Checkpoints["compare"]>>) {
  const dir = temp();
  await c.stage(
    plan.top,
    plan.saved,
    plan.changes.filter((f) => f.action === "restore").map((f) => f.path),
    dir,
  );
  return dir;
}

describe("checkpoints", () => {
  test("staging extracts changed and deleted files only and leaves the working tree and index alone", async () => {
    const dir = repo();
    write(dir, { "b.txt": "b1", "a.txt": "a2", "keep.log": "log1" });
    git(dir, "add", "a.txt"); // a staged change the user has
    const staged = git(dir, "diff", "--cached", "--name-only");
    const c = checkpoints();
    assert.equal(await c.save(dir, "turn-1"), true);
    // The turn: edits a tracked file, deletes an untracked one, adds a file, touches an ignored one.
    write(dir, { "a.txt": "a3", "new.txt": "n", "keep.log": "log2" });
    rmSync(join(dir, "b.txt"));
    const plan = await c.compare(dir, "turn-1");
    assert.deepEqual(
      plan.changes.toSorted((x, y) => x.path.localeCompare(y.path)),
      [
        { path: "a.txt", action: "restore" },
        { path: "b.txt", action: "restore" },
        { path: "new.txt", action: "remove" },
      ],
    );
    const target = await extractTargets(c, plan);
    assert.equal(read(target, "a.txt"), "a2");
    assert.equal(read(target, "b.txt"), "b1");
    assert.equal(existsSync(join(target, "new.txt")), false);
    assert.equal(read(dir, "new.txt"), "n");
    assert.equal(read(dir, "keep.log"), "log2", "ignored files are never touched");
    assert.equal(git(dir, "diff", "--cached", "--name-only"), staged, "the user's staging area is as it was");
    assert.equal(git(dir, "log", "--oneline").trim().split("\n").length, 1, "no commit on the branch");
    assert.deepEqual((await c.compare(dir, "turn-1")).changes, plan.changes);
  });

  test("a project in a subfolder undoes only its own files", async () => {
    const dir = repo();
    const project = join(dir, "sub");
    const c = checkpoints();
    await c.save(project, "turn-2");
    write(dir, { "a.txt": "outside", "sub/s.txt": "inside" });
    const plan = await c.compare(project, "turn-2");
    assert.deepEqual(plan.changes, [{ path: "sub/s.txt", action: "restore" }]);
    assert.equal(read(await extractTargets(c, plan), "sub/s.txt"), "s1");
    assert.equal(read(dir, "a.txt"), "outside");
  });

  test("the diff since a checkpoint covers the project's own files, cut between whole files when too large", async () => {
    const dir = repo();
    const project = join(dir, "sub");
    const c = checkpoints();
    await c.save(project, "turn-d");
    // The last file falls past what is read at all: still counted.
    write(dir, { "a.txt": "outside", "sub/s.txt": "s2", "sub/t.txt": "t".repeat(400), "sub/u.txt": "u".repeat(400) });
    const whole = await c.diff(project, "turn-d", 1024 * 1024);
    assert.deepEqual([whole.files, whole.truncated], [3, false]);
    assert.deepEqual(
      await c.changedPaths(project, "turn-d"),
      ["s.txt", "t.txt", "u.txt"],
      "named from the project folder, not the repository",
    );
    assert.match(whole.patch, /^diff --git a\/sub\/s\.txt/m);
    assert.match(whole.patch, /^\+s2$/m);
    assert.doesNotMatch(whole.patch, /a\.txt/);
    const cut = await c.diff(project, "turn-d", 300);
    assert.deepEqual([cut.files, cut.truncated], [3, true]);
    assert.match(cut.patch, /sub\/s\.txt/);
    assert.doesNotMatch(cut.patch, /sub\/t\.txt/);
    // Up to the files saved at the end of the turn: what changed after it is not counted.
    await c.save(project, endCheckpoint("turn-d"));
    write(dir, { "sub/later.txt": "later" });
    assert.deepEqual(await c.changedPaths(project, "turn-d", endCheckpoint("turn-d")), ["s.txt", "t.txt", "u.txt"]);
    assert.ok((await c.changedPaths(project, "turn-d")).includes("later.txt"), "without an end: the files now");
    await assert.rejects(c.changedPaths(project, "turn-d", endCheckpoint("never")), CheckpointUnavailable);
    await c.drop(project, endCheckpoint("turn-d"));
    await assert.rejects(c.changedPaths(project, "turn-d", endCheckpoint("turn-d")), CheckpointUnavailable);
    // Dropping again or outside git is a no-op.
    await c.drop(project, endCheckpoint("turn-d"));
    await c.drop(temp(), endCheckpoint("turn-d"));
  });

  test("files changed since the preview are not touched until it is taken again", async () => {
    const dir = repo();
    const c = checkpoints();
    await c.save(dir, "turn-3");
    write(dir, { "a.txt": "turn" });
    const plan = await c.compare(dir, "turn-3");
    write(dir, { "other.txt": "another conversation" });
    assert.notDeepEqual(await c.compare(dir, "turn-3"), plan);
    assert.equal(read(dir, "other.txt"), "another conversation");
    assert.equal(read(dir, "a.txt"), "turn");
  });

  test("a file ignored during the turn keeps its content", async () => {
    const dir = repo();
    write(dir, { "local.cfg": "mine" });
    const c = checkpoints();
    await c.save(dir, "turn-4");
    write(dir, { ".gitignore": "*.log\nlocal.cfg\n", "local.cfg": "changed since" });
    const plan = await c.compare(dir, "turn-4");
    assert.deepEqual(plan.changes, [{ path: ".gitignore", action: "restore" }]);
    assert.equal(existsSync(join(await extractTargets(c, plan), "local.cfg")), false);
    assert.equal(read(dir, "local.cfg"), "changed since");
  });

  test("a project folder named like a pathspec means only itself", async () => {
    const dir = repo();
    write(dir, { "p*/x.txt": "x1", "pa/y.txt": "y1" });
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "more");
    const project = join(dir, "p*");
    const c = checkpoints();
    await c.save(project, "turn-5");
    write(dir, { "p*/x.txt": "x2", "pa/y.txt": "y2" });
    const plan = await c.compare(project, "turn-5");
    assert.deepEqual(plan.changes, [{ path: "p*/x.txt", action: "restore" }]);
    assert.equal(read(await extractTargets(c, plan), "p*/x.txt"), "x1");
    assert.equal(read(dir, "pa/y.txt"), "y2");
  });

  test("a preview no longer true (an ignored file moved away) is taken again", async () => {
    const dir = repo();
    write(dir, { "local.cfg": "mine" });
    const c = checkpoints();
    await c.save(dir, "turn-6");
    write(dir, { ".gitignore": "*.log\nlocal.cfg\n" });
    const plan = await c.compare(dir, "turn-6");
    assert.deepEqual(plan.changes, [{ path: ".gitignore", action: "restore" }]);
    rmSync(join(dir, "local.cfg"));
    assert.notDeepEqual(await c.compare(dir, "turn-6"), plan);
    assert.equal(existsSync(join(dir, "local.cfg")), false);
  });

  test("a file replaced by a folder can be extracted into staging", async () => {
    const dir = repo();
    const c = checkpoints();
    await c.save(dir, "turn-7");
    rmSync(join(dir, "a.txt"));
    write(dir, { "a.txt/inner.txt": "i" });
    const plan = await c.compare(dir, "turn-7");
    assert.equal(read(await extractTargets(c, plan), "a.txt"), "a1");
  });

  test("a folder holding files the turn did not add is not undone", async () => {
    const dir = repo();
    const c = checkpoints();
    await c.save(dir, "turn-8");
    rmSync(join(dir, "a.txt"));
    write(dir, { "a.txt/inner.txt": "i", "a.txt/x.log": "ignored" });
    await assert.rejects(c.compare(dir, "turn-8"), CheckpointUnavailable);
    assert.equal(read(dir, "a.txt/x.log"), "ignored");
  });

  test("a project folder whose name starts with two dots is still a project", async () => {
    const dir = repo();
    write(dir, { "..notes/n.txt": "n1" });
    const c = checkpoints();
    assert.equal(await c.save(join(dir, "..notes"), "turn-9"), true);
  });

  test("outside git, or without a checkpoint, there is nothing to undo", async () => {
    const c = checkpoints();
    const plain = temp();
    assert.equal(await c.save(plain, "t"), false);
    await assert.rejects(c.compare(plain, "t"), CheckpointUnavailable);
    await assert.rejects(c.compare(repo(), "never-saved"), CheckpointUnavailable);
  });
});

async function runCaptureTurn(
  dir: string,
  mutate: () => void,
  options: { logs?: unknown[][]; spyArgs?: string[][]; failIndexRead?: boolean } = {},
) {
  const db = openDatabase(":memory:");
  const supervisor = new ProcessSupervisor(db, () => {});
  const origRun = supervisor.run.bind(supervisor);
  if (options.spyArgs || options.failIndexRead) {
    supervisor.run = (req) => {
      options.spyArgs?.push([...(req.args ?? [])]);
      if (options.failIndexRead && req.label === "git ls-files" && req.args?.includes("--stage")) {
        return Promise.resolve({
          code: 128,
          signal: null,
          stdout: "",
          stderr: "fatal: corrupt index",
          timedOut: false,
        });
      }
      return origRun(req);
    };
  }
  const c = new Checkpoints({ supervisor, log: (...args) => options.logs?.push(args) });
  const orchestrator = new Orchestrator(db);
  let seq = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++seq}`, command });
  run({ type: "project.create", projectId: "p1", name: "app", path: dir });
  run({ type: "thread.create", threadId: "t1", projectId: "p1", title: "T", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "go" });
  const turnId = orchestrator.readModel.activeTurn("t1")!.id;
  assert.equal(await c.save(dir, turnId), true);
  mutate();
  assert.equal(await c.save(dir, endCheckpoint(turnId)), true);
  run({ type: "turn.markCompleted", threadId: "t1", turnId, status: "completed", error: null, usage: null });
  const handler = captureHandler(orchestrator, c, async () => {});
  if (options.spyArgs) options.spyArgs.length = 0;
  const cmds = (await handler({ turnId, capture: true }, { effectId: 1, attempt: 1 })) ?? [];
  for (const cmd of cmds) run(cmd);
  const capture = orchestrator.readModel.turnCapture(turnId)!;
  db.close();
  return capture;
}

describe("turn capture HEAD and index baseline evidence", () => {
  test("skips baseline queries on zero delta, and skips ls-files when no endpoint has after == HEAD", async () => {
    const dir = realpathSync(repo());
    const calls: string[][] = [];
    const zero = await runCaptureTurn(dir, () => {}, { spyArgs: calls });
    assert.equal(zero.files.length, 0);
    assert.ok(!calls.some((a) => a.includes("ls-tree") || a.includes("HEAD^{tree}") || a.includes("ls-files")));

    calls.length = 0;
    const dirty = await runCaptureTurn(dir, () => write(dir, { "a.txt": "a2" }), { spyArgs: calls });
    assert.match(dirty.files[0]?.runtimeEvidence.headState ?? "", /^100644:[0-9a-f]{40}$/);
    assert.equal(dirty.files[0]?.runtimeEvidence.indexState, undefined);
    assert.ok(!calls.some((a) => a.includes("ls-files")), "ls-files must not run when after != HEAD");
  });

  test("records HEAD/index baselines across commit-in-turn, commit-then-modify, renames, staged-revert, and unborn 1 AD", async () => {
    const dir = realpathSync(repo());
    write(dir, {
      "committed.txt": "c1\n",
      "commit-edit.txt": "m1\n",
      "staged-revert.txt": "h1\n",
      "staged-del.txt": "k1\n",
      "ren-old.txt": "unique-rename-body-1234567890\n",
    });
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "more");
    write(dir, { "staged-revert.txt": "staged-v2\n" });
    git(dir, "add", "staged-revert.txt");
    const stagedRev = git(dir, "ls-files", "--stage", "--", "staged-revert.txt").trim().split(/\s+/);
    git(dir, "rm", "--cached", "-q", "staged-del.txt");
    write(dir, { "staged-del.txt": "temp\n" });
    const headEntry = (p: string) => {
      const [mode, , oid] = git(dir, "ls-tree", "HEAD", "--", p).trim().split(/\s+/);
      return `${mode}:${oid}`;
    };
    const origCommitEdit = headEntry("commit-edit.txt");
    const origStagedRevert = headEntry("staged-revert.txt");
    const origStagedDel = headEntry("staged-del.txt");
    const origRen = headEntry("ren-old.txt");

    const captured = await runCaptureTurn(dir, () => {
      write(dir, { "committed.txt": "c2\n", "commit-edit.txt": "m2\n" });
      git(dir, "add", "committed.txt", "commit-edit.txt");
      git(dir, "commit", "-qm", "in-turn", "--", "committed.txt", "commit-edit.txt");
      write(dir, { "commit-edit.txt": "m3\n", "staged-revert.txt": "h1\n", "staged-del.txt": "k1\n" });
      git(dir, "mv", "ren-old.txt", "ren-new.txt");
    });

    const byPath = new Map(captured.files.map((f) => [f.repoPath, f]));
    const after = (f: (typeof captured.files)[number]) =>
      f.afterPresent ? `${f.afterMode}:${f.afterDigest}` : HEAD_STATE_ABSENT;

    // Committed in turn -> after == headState and index == HEAD (indexState omitted).
    assert.equal(byPath.get("committed.txt")?.runtimeEvidence.headState, after(byPath.get("committed.txt")!));
    assert.equal(byPath.get("committed.txt")?.runtimeEvidence.indexState, undefined);
    // Commit-then-modify -> headState is committed version (!= orig, != after).
    assert.notEqual(byPath.get("commit-edit.txt")?.runtimeEvidence.headState, origCommitEdit);
    assert.notEqual(byPath.get("commit-edit.txt")?.runtimeEvidence.headState, after(byPath.get("commit-edit.txt")!));
    // Reverted worktree back to HEAD while index diverges -> non-HEAD stage-0 indexState recorded.
    assert.equal(byPath.get("staged-revert.txt")?.runtimeEvidence.headState, origStagedRevert);
    assert.equal(byPath.get("staged-revert.txt")?.runtimeEvidence.indexState, `${stagedRev[0]}:${stagedRev[1]}`);
    assert.equal(byPath.get("staged-del.txt")?.runtimeEvidence.headState, origStagedDel);
    assert.equal(byPath.get("staged-del.txt")?.runtimeEvidence.indexState, HEAD_STATE_ABSENT);
    // Uncommitted rename endpoints.
    assert.equal(byPath.get("ren-new.txt")?.runtimeEvidence.headState, HEAD_STATE_ABSENT);
    assert.equal(byPath.get("ren-new.txt")?.runtimeEvidence.oldHeadState, origRen);

    // Unborn staged-add split rename (R1-3): old endpoint has after == absent == HEAD, records non-HEAD oldIndexState.
    const unborn = realpathSync(temp());
    git(unborn, "init", "-q", "-b", "main");
    write(unborn, { delete: "keep" });
    git(unborn, "add", "delete");
    const stagedDel = git(unborn, "ls-files", "--stage", "--", "delete").trim().split(/\s+/);
    const r13 = await runCaptureTurn(unborn, () => {
      rmSync(join(unborn, "delete"));
      write(unborn, { new: "keep" });
    });
    assert.equal(r13.files[0]?.changeType, "rename");
    assert.equal(r13.files[0]?.runtimeEvidence.headState, HEAD_STATE_ABSENT);
    assert.equal(r13.files[0]?.runtimeEvidence.oldHeadState, HEAD_STATE_ABSENT);
    assert.equal(r13.files[0]?.runtimeEvidence.oldIndexState, `${stagedDel[0]}:${stagedDel[1]}`);
    assert.equal(r13.files[0]?.runtimeEvidence.indexState, undefined);
  });

  test("logs diagnostics, omits unavailable baseline fields, and preserves capture on HEAD or index I/O failure", async () => {
    const dir = realpathSync(repo());
    const headLogs: unknown[][] = [];
    const headFail = await runCaptureTurn(
      dir,
      () => {
        write(dir, { "a.txt": "a2" });
        writeFileSync(join(dir, ".git/refs/heads", git(dir, "symbolic-ref", "--short", "HEAD").trim()), "corrupt\n");
      },
      { logs: headLogs },
    );
    assert.ok(headFail.set.beforeTree && headFail.set.afterTree);
    assert.equal(headFail.files[0]?.runtimeEvidence.headState, undefined);
    assert.equal(headFail.files[0]?.runtimeEvidence.indexState, undefined);
    assert.ok(headLogs.some((entry) => String(entry[0]).includes("failed to read Git HEAD baselines")));

    const dir2 = realpathSync(repo());
    const indexLogs: unknown[][] = [];
    const indexFail = await runCaptureTurn(
      dir2,
      () => {
        write(dir2, { "a.txt": "a2" });
        git(dir2, "add", "a.txt");
        git(dir2, "commit", "-qm", "c2");
      },
      { logs: indexLogs, failIndexRead: true },
    );
    assert.match(indexFail.files[0]?.runtimeEvidence.headState ?? "", /^100644:[0-9a-f]{40}$/);
    assert.equal(indexFail.files[0]?.runtimeEvidence.indexState, undefined);
    assert.ok(indexLogs.some((entry) => String(entry[0]).includes("failed to read Git index baselines")));
  });
});
