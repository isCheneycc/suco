import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { makeTempDir } from "../temp.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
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
