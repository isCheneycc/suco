import { fileKeys, resolveCheckout, tryFileKeys } from "../workspaces/checkoutIdentity.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { GIT_FILE_DIFF_MAX_BYTES } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import {
  addedPatch,
  cutPatch,
  GitChangesReader,
  NotRepository,
  OutsideFolder,
  parseNumstatFiles,
  parsePorcelain,
} from "./changes.ts";

const checkout = (path: string) => resolveCheckout({ path, kind: "local", environmentId: "test" });
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanup.splice(0)) done();
});

const temp = () => {
  const dir = realpathSync(makeTempDir("suco-changes-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", ...args], {
    cwd: dir,
    stdio: "ignore",
  });
const write = (dir: string, files: Record<string, string | Buffer>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
};

function repo(): string {
  const dir = temp();
  git(dir, "init", "-q", "-b", "main");
  write(dir, {
    ".gitignore": "*.log\n",
    "keep.txt": "same\n",
    "edit.txt": "one\ntwo\nthree\n",
    "gone.txt": "bye\n",
    "old name.txt": "moved\nalong\n",
    "sub/inner.txt": "in\n",
  });
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

const reader = () => new GitChangesReader({ supervisor: new ProcessSupervisor(openDatabase(":memory:"), () => {}) });
const nobody = () => ({ touchedBy: new Map(), mine: new Set<string>() });

describe("git changes (改动 Tab)", () => {
  test("modified, added, deleted, renamed, untracked and binary files, with their lines; ignored ones left out", async () => {
    const dir = repo();
    write(dir, {
      "edit.txt": "one\n2\nthree\nfour\n",
      "staged new.ts": "a\nb\n",
      "untracked 中文.md": "x\ny\nz",
      "image.bin": Buffer.from([0x89, 0x50, 0x00, 0x01]),
      "debug.log": "ignored\n",
    });
    git(dir, "add", "staged new.ts");
    unlinkSync(join(dir, "gone.txt"));
    git(dir, "mv", "old name.txt", "new name.txt");
    const result = await reader().changes(checkout(dir), nobody);
    assert.equal(result.state, "ready");
    if (result.state !== "ready") return;
    assert.equal(result.branch, "main");
    assert.match(result.head ?? "", /^[0-9a-f]{7}$/);
    const byPath = new Map(result.files.map((f) => [f.path, f]));
    assert.deepEqual([...byPath.keys()].toSorted(), [
      "edit.txt",
      "gone.txt",
      "image.bin",
      "new name.txt",
      "staged new.ts",
      "untracked 中文.md",
    ]);
    assert.deepEqual(
      (({ status, staged, unstaged, added, removed, binary }) => ({
        status,
        staged,
        unstaged,
        added,
        removed,
        binary,
      }))(byPath.get("edit.txt")!),
      { status: "modified", staged: false, unstaged: true, added: 2, removed: 1, binary: false },
    );
    assert.equal(byPath.get("gone.txt")?.status, "deleted");
    assert.equal(byPath.get("gone.txt")?.removed, 1);
    assert.deepEqual([byPath.get("staged new.ts")?.status, byPath.get("staged new.ts")?.staged], ["added", true]);
    assert.deepEqual(
      [byPath.get("new name.txt")?.status, byPath.get("new name.txt")?.oldPath],
      ["renamed", "old name.txt"],
    );
    assert.deepEqual(
      [byPath.get("untracked 中文.md")?.status, byPath.get("untracked 中文.md")?.added],
      ["untracked", 3],
    );
    assert.deepEqual([byPath.get("image.bin")?.binary, byPath.get("image.bin")?.added], [true, null]);
    assert.equal(result.total, 6);
    assert.equal(result.truncated, false);
  });

  test("a project in a subfolder sees its own files only, relative to it, with who changed them", async () => {
    const dir = repo();
    write(dir, { "sub/inner.txt": "changed\n", "edit.txt": "outside\n" });
    const result = await reader().changes(checkout(join(dir, "sub")), (paths) => ({
      touchedBy: new Map(paths.map((p) => [p, [{ threadId: "t1", touchedAt: 5 }]])),
      mine: new Set(paths),
    }));
    assert.equal(result.state, "ready");
    if (result.state !== "ready") return;
    assert.deepEqual(
      result.files.map((f) => [f.path, f.touchedBy, f.mine]),
      [["inner.txt", [{ threadId: "t1", touchedAt: 5 }], true]],
    );
  });

  test("a clean repository, one before its first commit, and a folder in no repository", async () => {
    const clean = await reader().changes(checkout(repo()), nobody);
    assert.deepEqual(clean.state === "ready" && [clean.files, clean.total], [[], 0]);
    const fresh = temp();
    git(fresh, "init", "-q", "-b", "main");
    write(fresh, { "a.txt": "a\n" });
    const first = await reader().changes(checkout(fresh), nobody);
    assert.equal(first.state === "ready" && first.head, null);
    assert.deepEqual(first.state === "ready" && first.files.map((f) => f.status), ["untracked"]);
    assert.deepEqual(await reader().changes(checkout(temp()), nobody), { state: "notRepo" });
  });

  test("the summary and exact lookup include unlisted changes, including ownership, before truncation", async () => {
    const dir = repo();
    write(
      dir,
      Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`f${String(i).padStart(3, "0")}`, "one\ntwo"])),
    );
    unlinkSync(join(dir, "gone.txt"));
    const target = "f500";
    const owners = (paths: string[]) => ({ touchedBy: new Map(), mine: new Set(paths.filter((p) => p === target)) });
    const r = reader();
    const result = await r.changes(checkout(dir), owners);
    assert.equal(result.state, "ready");
    if (result.state !== "ready") return;
    assert.deepEqual(result.summary, { total: 502, mine: 1, added: 1002, removed: 1 });
    assert.equal(result.truncated, true);
    assert.equal(result.files.length, 500);
    assert.ok(!result.files.some((f) => f.mine));
    const last = await r.fileChange(checkout(dir), "f500", owners);
    assert.equal(last?.added, 2);
    assert.equal(last?.mine, true);
    assert.match((await r.fileDiff(checkout(dir), "f500")).patch, /[+]two/);
    assert.equal(await r.fileChange(checkout(dir), "keep.txt", owners), null);
    assert.equal(await r.fileChange(checkout(dir), "sub", owners), null);
    await assert.rejects(r.fileChange(checkout(dir), "../outside", owners), OutsideFolder);
    git(dir, "mv", "old name.txt", "new name.txt");
    assert.equal((await r.fileChange(checkout(dir), "new name.txt", owners))?.oldPath, "old name.txt");
    assert.match((await r.fileDiff(checkout(dir), "new name.txt")).patch, /rename from old name/);
    await assert.rejects(r.fileDiff(checkout(dir), "new name.txt", "gone.txt"), OutsideFolder);
  });

  test("a separate Git directory and shell metacharacters stay literal in checkout reads", async () => {
    const parent = temp();
    const dir = join(parent, "repo ' $HOME");
    const metadata = join(parent, "metadata $HOME");
    git(parent, "init", "-q", "--separate-git-dir", metadata, dir);
    const path = "a ' \" $(false) * .txt";
    write(dir, { [path]: "inside\n", "other.txt": "unrelated\n" });
    git(dir, "add", ".");
    const result = await reader().fileDiff(checkout(dir), path);
    assert.match(result.patch, /[+]inside/);
    assert.doesNotMatch(result.patch, /unrelated/);
  });

  test("a copy does not include an independent edit of its source", async () => {
    const dir = repo();
    git(dir, "config", "status.renames", "copies");
    write(dir, { "edit.txt": "new independent source\n", "copy.txt": "one\ntwo\nthree\n" });
    git(dir, "add", ".");
    const r = reader();
    const metadata = await r.fileChange(checkout(dir), "copy.txt", nobody);
    assert.equal(metadata?.status, "copied");
    assert.equal(metadata.oldPath, "edit.txt");
    const { patch } = await r.fileDiff(checkout(dir), "copy.txt", metadata.oldPath);
    assert.match(patch, /[+]three/);
    assert.doesNotMatch(patch, /independent source|edit\.txt/);
  });

  test("file-to-directory replacements do not put descendants in a deletion or rename patch", async () => {
    const dir = repo();
    git(dir, "mv", "old name.txt", "new.txt");
    unlinkSync(join(dir, "gone.txt"));
    write(dir, { "old name.txt/c": "unrelated child", "gone.txt/c": "unrelated child" });
    git(dir, "add", ".");
    const r = reader();
    const moved = await r.fileDiff(checkout(dir), "new.txt");
    assert.match(moved.patch, /rename from old name/);
    assert.doesNotMatch(moved.patch, /unrelated child|old name.txt\/c/);
    const gone = await r.fileDiff(checkout(dir), "gone.txt");
    assert.match(gone.patch, /deleted file/);
    assert.doesNotMatch(gone.patch, /unrelated child|gone.txt\/c/);
  });

  test("the destination of a rename can itself be under the old path", async () => {
    const dir = repo();
    git(dir, "mv", "old name.txt", "temp");
    mkdirSync(join(dir, "old name.txt"));
    git(dir, "mv", "temp", "old name.txt/nested");
    write(dir, { "old name.txt/sibling": "unrelated" });
    git(dir, "add", ".");
    const patch = (await reader().fileDiff(checkout(dir), "old name.txt/nested")).patch;
    assert.match(patch, /rename to old name.txt\/nested/);
    assert.doesNotMatch(patch, /unrelated/);
  });

  test("a rewritten staged rename includes the old side even when HEAD numstat splits it", async () => {
    const dir = repo();
    git(dir, "mv", "old name.txt", "new.txt");
    write(dir, { "new.txt": "completely different\n" });
    const r = reader();
    const list = await r.changes(checkout(dir), nobody);
    assert.ok(list.state === "ready");
    assert.deepEqual(list.summary, { total: 1, mine: 0, added: 1, removed: 2 });
    const file = await r.fileChange(checkout(dir), "new.txt", nobody);
    assert.deepEqual([file?.oldPath, file?.added, file?.removed], ["old name.txt", 1, 2]);
  });

  test("one file's diff: tracked, renamed, untracked text and binary, unchanged", async () => {
    const dir = repo();
    write(dir, { "edit.txt": "one\n2\nthree\n", "new.md": "hello\nworld\n", "blob.bin": Buffer.from([0, 1, 2]) });
    git(dir, "mv", "old name.txt", "new name.txt");
    const r = reader();
    const edit = await r.fileDiff(checkout(dir), "edit.txt");
    assert.match(edit.patch, /^diff --git a\/edit\.txt b\/edit\.txt/);
    assert.match(edit.patch, /^-two$/m);
    assert.match(edit.patch, /^\+2$/m);
    assert.deepEqual([edit.binary, edit.truncated], [false, false]);
    const renamed = await r.fileDiff(checkout(dir), "new name.txt", "old name.txt");
    assert.match(renamed.patch, /rename from old name\.txt/);
    const fresh = await r.fileDiff(checkout(dir), "new.md");
    assert.match(fresh.patch, /^new file mode 100644$/m);
    assert.match(fresh.patch, /^@@ -0,0 \+1,2 @@\n\+hello\n\+world\n$/m);
    const blob = await r.fileDiff(checkout(dir), "blob.bin");
    assert.equal(blob.binary, true);
    assert.deepEqual(await r.fileDiff(checkout(dir), "keep.txt"), {
      path: "keep.txt",
      patch: "",
      binary: false,
      truncated: false,
    });
  });

  test("a large diff is cut before a hunk, a large new file to whole lines", async () => {
    const dir = repo();
    const lines = Array.from({ length: 40_000 }, (_, i) => `line ${i} ${"x".repeat(20)}`);
    write(dir, { "big.txt": `${lines.join("\n")}\n` });
    git(dir, "add", "big.txt");
    git(dir, "commit", "-qm", "big");
    write(dir, { "big.txt": `${lines.map((l, i) => (i % 10 === 0 ? `${l} changed` : l)).join("\n")}\n` });
    const r = reader();
    const big = await r.fileDiff(checkout(dir), "big.txt");
    assert.equal(big.truncated, true);
    assert.ok(Buffer.byteLength(big.patch) <= GIT_FILE_DIFF_MAX_BYTES);
    assert.match(big.patch, /\n$/);
    assert.doesNotMatch(big.patch.slice(big.patch.lastIndexOf("\n@@ ") + 1), /^@@ [^\n]*$/, "never a header alone");
    write(dir, { "huge new.txt": `${lines.join("\n")}\n` });
    const fresh = await r.fileDiff(checkout(dir), "huge new.txt");
    assert.equal(fresh.truncated, true);
    const count = Number(/^@@ -0,0 \+1,(\d+) @@$/m.exec(fresh.patch)?.[1]);
    assert.equal(fresh.patch.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length, count);
  });

  test("paths that lead out of the folder, through `..` spelling or a linked folder, are refused", async () => {
    const dir = repo();
    const outside = temp();
    write(outside, { "secret.txt": "nope\n" });
    symlinkSync(outside, join(dir, "linked"));
    const r = reader();
    await assert.rejects(r.fileDiff(checkout(dir), "linked/secret.txt"), OutsideFolder);
    await assert.rejects(r.fileChange(checkout(dir), "linked/secret.txt", nobody), OutsideFolder);
    await assert.rejects(r.fileDiff(checkout(temp()), "a.txt"), NotRepository);
  });

  test("an untracked link shows its target's name, never what it points to; an unreadable file fails, not empty", async () => {
    const dir = repo();
    const outside = temp();
    write(outside, { "secret.txt": "top secret\n" });
    symlinkSync(join(outside, "secret.txt"), join(dir, "peek.txt"));
    write(dir, { "locked.txt": "x\n" });
    chmodSync(join(dir, "locked.txt"), 0o000);
    cleanup.unshift(() => chmodSync(join(dir, "locked.txt"), 0o644));
    const r = reader();
    const link = await r.fileDiff(checkout(dir), "peek.txt");
    assert.match(link.patch, /^new file mode 120000$/m);
    assert.doesNotMatch(link.patch, /top secret/);
    assert.match(link.patch, /secret\.txt/);
    await assert.rejects(r.fileDiff(checkout(dir), "locked.txt"), /EACCES|permission/i);
    // A new file in a folder git can no longer read: a failure, not "no change".
    write(dir, { "shut/inner.txt": "x\n" });
    chmodSync(join(dir, "shut"), 0o000);
    cleanup.unshift(() => chmodSync(join(dir, "shut"), 0o755));
    await assert.rejects(r.fileDiff(checkout(dir), "shut/inner.txt"), /EACCES|permission/i);
    chmodSync(join(dir, "shut"), 0o755);
    const listed = await r.changes(checkout(dir), nobody);
    assert.equal(listed.state === "ready" && listed.files.find((f) => f.path === "peek.txt")?.added, 1);
  });

  test("cancels and settles the concurrent diff process before rejecting when status fails", async (t) => {
    const dir = repo();
    const db = openDatabase(":memory:");
    const supervisor = new ProcessSupervisor(db, () => {});
    t.after(async () => {
      await supervisor.stopAll();
      db.close();
    });
    const origRun = supervisor.run.bind(supervisor);
    let diffSignal: AbortSignal | undefined;
    let diffStarted!: () => void;
    const waitDiffStarted = new Promise<void>((resolve) => {
      diffStarted = resolve;
    });
    t.mock.method(supervisor, "run", async (request: Parameters<typeof origRun>[0]) => {
      if (request.label === "git diff") {
        diffSignal = request.signal;
        diffStarted();
        return origRun({ ...request, command: "/bin/sleep", args: ["60"] });
      }
      await waitDiffStarted;
      return { code: 1, signal: null, stdout: "", stderr: "status failed", timedOut: false };
    });
    const r = new GitChangesReader({ supervisor });
    await assert.rejects(r.changes(checkout(dir), nobody), /git status exited with 1: status failed/);
    assert.equal(diffSignal?.aborted, true, "speculative git diff should be aborted when status fails");
    assert.equal(supervisor.runningCount, 0, "no child process may outlive a rejected changes() call");
    assert.equal(db.prepare("SELECT pgid FROM processes").all().length, 0);
  });

  test("cancels and settles the speculative HEAD diff when status finds an unborn repository", async (t) => {
    const fresh = temp();
    git(fresh, "init", "-q", "-b", "main");
    write(fresh, { "a.txt": "a\n" });
    const db = openDatabase(":memory:");
    const supervisor = new ProcessSupervisor(db, () => {});
    t.after(async () => {
      await supervisor.stopAll();
      db.close();
    });
    const origRun = supervisor.run.bind(supervisor);
    let headDiffSignal: AbortSignal | undefined;
    let headDiffStarted!: () => void;
    const waitHeadDiffStarted = new Promise<void>((resolve) => {
      headDiffStarted = resolve;
    });
    t.mock.method(supervisor, "run", async (request: Parameters<typeof origRun>[0]) => {
      if (request.label === "git diff" && request.args?.includes("HEAD")) {
        headDiffSignal = request.signal;
        headDiffStarted();
        return origRun({ ...request, command: "/bin/sleep", args: ["60"] });
      }
      if (request.label === "git status") await waitHeadDiffStarted;
      return origRun(request);
    });
    const r = new GitChangesReader({ supervisor });
    const result = await r.changes(checkout(fresh), nobody);
    assert.equal(result.state, "ready");
    if (result.state !== "ready") return;
    assert.equal(result.head, null);
    assert.deepEqual(
      result.files.map((f) => f.path),
      ["a.txt"],
    );
    assert.equal(headDiffSignal?.aborted, true, "speculative HEAD diff should be aborted on an unborn repo");
    assert.equal(supervisor.runningCount, 0);
    assert.equal(db.prepare("SELECT pgid FROM processes").all().length, 0);
  });
});

const hunk = (n: number) => `@@ -${n},1 +${n},1 @@\n-${"o".repeat(40)}\n+${"n".repeat(40)}\n`;

describe("a new file's patch", () => {
  test("whole lines within the byte budget, short lines and the header counted", () => {
    const text = `${Array.from({ length: 5000 }, (_, i) => String(i % 10)).join("\n")}\n`;
    const result = addedPatch("f.txt", "diff --git a/f.txt b/f.txt\nnew file mode 100644\n", text, false, 4096);
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.patch) <= 4096, `${Buffer.byteLength(result.patch)} bytes`);
    const count = Number(/^@@ -0,0 \+1,(\d+) @@$/m.exec(result.patch)?.[1]);
    assert.equal(result.patch.split("\n").filter((l) => /^\+\d$/.test(l)).length, count);
    const small = addedPatch("f.txt", "", "a\nb", false, 4096);
    assert.deepEqual([small.truncated, small.patch.endsWith("+b\n\\ No newline at end of file\n")], [false, true]);
    const cut = addedPatch("f.txt", "", "a\nhalf", true, 4096);
    assert.deepEqual([cut.truncated, /\+half/.test(cut.patch)], [true, false], "a line cut by the read never shows");
  });
});

describe("git output parsing", () => {
  test("porcelain v2: every kind of record, paths with spaces, a rename's original path", () => {
    const out = [
      "# branch.oid 0123456789abcdef",
      "# branch.head feature/x",
      "1 .M N... 100644 100644 100644 a b src/a b.ts",
      "1 A. N... 000000 100644 100644 0 b added.ts",
      "2 R. N... 100644 100644 100644 a b R100 new name.ts",
      "old name.ts",
      "2 C. N... 100644 100644 100644 a b C75 copy.ts",
      "orig.ts",
      "u UU N... 1 2 3 4 a b c conflict me.ts",
      "? untracked 中文.md",
      "",
    ].join("\0");
    const parsed = parsePorcelain(out);
    assert.equal(parsed.branch, "feature/x");
    assert.deepEqual(
      parsed.entries.map((e) => [e.path, e.oldPath, e.status, e.staged, e.unstaged]),
      [
        ["src/a b.ts", null, "modified", false, true],
        ["added.ts", null, "added", true, false],
        ["new name.ts", "old name.ts", "renamed", true, false],
        ["copy.ts", "orig.ts", "copied", true, false],
        ["conflict me.ts", null, "conflicted", true, true],
        ["untracked 中文.md", null, "untracked", false, true],
      ],
    );
  });

  test("numstat with renames and binary files", () => {
    const out = ["3\t1\tsrc/a.ts", "-\t-\timg.png", "2\t0\t", "old.ts", "new.ts", ""].join("\0");
    assert.deepEqual(
      [...parseNumstatFiles(out)],
      [
        ["src/a.ts", { added: 3, removed: 1, binary: false }],
        ["img.png", { added: null, removed: null, binary: true }],
        ["new.ts", { added: 2, removed: 0, binary: false }],
      ],
    );
  });

  test("a patch is cut before a hunk; one whose first hunk does not fit comes back empty", () => {
    const head = "diff --git a/f b/f\n--- a/f\n+++ b/f\n";
    const patch = head + hunk(1) + hunk(10) + hunk(20);
    const cut = cutPatch("f", patch, head.length + hunk(1).length + 10);
    assert.deepEqual([cut.patch, cut.truncated], [head + hunk(1), true]);
    assert.deepEqual(cutPatch("f", patch, 20), { path: "f", patch: "", binary: false, truncated: true });
    assert.deepEqual(cutPatch("f", patch, 10_000), { path: "f", patch, binary: false, truncated: false });
  });

  test("P2-06: short-circuits untracked line counting on budget exhaustion and >500 files with unknown total while keeping ownership accurate", async () => {
    const dir = repo();
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) {
      files[`bulk/${String(i).padStart(3, "0")}.txt`] = "a".repeat(2047) + "\n"; // 2 KiB each
    }
    write(dir, files);
    const id = checkout(dir);

    // 1. Controlled budget exhaustion: 5 KiB budget reads first 2 files (4 KiB), hits budgetExhausted on 3rd, skips remaining 17.
    const openedSmall: string[] = [];
    const rSmall = new GitChangesReader({
      supervisor: new ProcessSupervisor(openDatabase(":memory:"), () => {}),
      countBudgetBytes: 5 * 1024,
      onCountOpen: (p) => openedSmall.push(p),
    });
    const smallRes = await rSmall.changes(id, (paths) => ({
      touchedBy: new Map(),
      mine: new Set(paths.filter((p) => p.endsWith("019.txt") || p.endsWith("000.txt"))),
    }));
    assert.equal(smallRes.state, "ready");
    if (smallRes.state !== "ready") return;
    assert.equal(openedSmall.length, 3, "stops opening files immediately after budget exhaustion");
    assert.equal(smallRes.summary.total, 20);
    assert.equal(smallRes.summary.mine, 2, "ownership across all 20 files stays accurate");
    assert.equal(smallRes.summary.added, null);

    // 2. >500 files with first file > 1 MiB (totalAdded = null): skips counting entries beyond GIT_CHANGES_MAX_FILES (500).
    const dir2 = repo();
    const many: Record<string, string> = { "bulk/0000-over1m.txt": "x\n".repeat(550_000) };
    for (let i = 1; i < 520; i++) {
      many[`bulk/${String(i).padStart(4, "0")}.txt`] = "ok\n";
    }
    write(dir2, many);
    // Add a cyclic symlink (ELOOP) to verify batch tryFileKeys isolates it without breaking other ownership entries.
    symlinkSync("loop-b", join(dir2, "bulk/loop-a"));
    symlinkSync("loop-a", join(dir2, "bulk/loop-b"));
    const id2 = checkout(dir2);

    const openedMany: string[] = [];
    const rMany = new GitChangesReader({
      supervisor: new ProcessSupervisor(openDatabase(":memory:"), () => {}),
      onCountOpen: (p) => openedMany.push(p),
    });
    const manyRes = await rMany.changes(id2, (paths) => ({
      touchedBy: new Map(),
      mine: new Set(paths.filter((p) => p.endsWith("0519.txt") || p.endsWith("0001.txt"))),
    }));
    assert.equal(manyRes.state, "ready");
    if (manyRes.state !== "ready") return;
    assert.equal(openedMany.length, 500, "never opens untracked files past 500 when totalAdded is already null");
    assert.equal(manyRes.files.length, 500);
    assert.equal(manyRes.truncated, true);
    assert.equal(manyRes.summary.total, 522);
    assert.equal(manyRes.summary.mine, 2);
    assert.equal(manyRes.summary.added, null);

    // 3. Batch tryFileKeys matches fileKeys on valid paths and returns null for ELOOP.
    const batch = tryFileKeys(id2, ["bulk/0001.txt", "bulk/loop-a", "sub/inner.txt"]);
    const single = fileKeys(id2, ["bulk/0001.txt", "sub/inner.txt"]);
    assert.deepEqual(batch[0], single[0]);
    assert.equal(batch[1], null);
    assert.deepEqual(batch[2], single[1]);
  });
});
