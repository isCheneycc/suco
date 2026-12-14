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
    const result = await reader().changes(dir, nobody);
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
    const result = await reader().changes(join(dir, "sub"), (paths) => ({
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
    const clean = await reader().changes(repo(), nobody);
    assert.deepEqual(clean.state === "ready" && [clean.files, clean.total], [[], 0]);
    const fresh = temp();
    git(fresh, "init", "-q", "-b", "main");
    write(fresh, { "a.txt": "a\n" });
    const first = await reader().changes(fresh, nobody);
    assert.equal(first.state === "ready" && first.head, null);
    assert.deepEqual(first.state === "ready" && first.files.map((f) => f.status), ["untracked"]);
    assert.deepEqual(await reader().changes(temp(), nobody), { state: "notRepo" });
  });

  test("one file's diff: tracked, renamed, untracked text and binary, unchanged", async () => {
    const dir = repo();
    write(dir, { "edit.txt": "one\n2\nthree\n", "new.md": "hello\nworld\n", "blob.bin": Buffer.from([0, 1, 2]) });
    git(dir, "mv", "old name.txt", "new name.txt");
    const r = reader();
    const edit = await r.fileDiff(dir, "edit.txt");
    assert.match(edit.patch, /^diff --git a\/edit\.txt b\/edit\.txt/);
    assert.match(edit.patch, /^-two$/m);
    assert.match(edit.patch, /^\+2$/m);
    assert.deepEqual([edit.binary, edit.truncated], [false, false]);
    const renamed = await r.fileDiff(dir, "new name.txt", "old name.txt");
    assert.match(renamed.patch, /rename from old name\.txt/);
    const fresh = await r.fileDiff(dir, "new.md");
    assert.match(fresh.patch, /^new file mode 100644$/m);
    assert.match(fresh.patch, /^@@ -0,0 \+1,2 @@\n\+hello\n\+world\n$/m);
    const blob = await r.fileDiff(dir, "blob.bin");
    assert.equal(blob.binary, true);
    assert.deepEqual(await r.fileDiff(dir, "keep.txt"), {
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
    const big = await r.fileDiff(dir, "big.txt");
    assert.equal(big.truncated, true);
    assert.ok(Buffer.byteLength(big.patch) <= GIT_FILE_DIFF_MAX_BYTES);
    assert.match(big.patch, /\n$/);
    assert.doesNotMatch(big.patch.slice(big.patch.lastIndexOf("\n@@ ") + 1), /^@@ [^\n]*$/, "never a header alone");
    write(dir, { "huge new.txt": `${lines.join("\n")}\n` });
    const fresh = await r.fileDiff(dir, "huge new.txt");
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
    await assert.rejects(r.fileDiff(dir, "linked/secret.txt"), OutsideFolder);
    await assert.rejects(r.fileDiff(temp(), "a.txt"), NotRepository);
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
    const link = await r.fileDiff(dir, "peek.txt");
    assert.match(link.patch, /^new file mode 120000$/m);
    assert.doesNotMatch(link.patch, /top secret/);
    assert.match(link.patch, /secret\.txt/);
    await assert.rejects(r.fileDiff(dir, "locked.txt"), /EACCES|permission/i);
    // A new file in a folder git can no longer read: a failure, not "no change".
    write(dir, { "shut/inner.txt": "x\n" });
    chmodSync(join(dir, "shut"), 0o000);
    cleanup.unshift(() => chmodSync(join(dir, "shut"), 0o755));
    await assert.rejects(r.fileDiff(dir, "shut/inner.txt"), /EACCES|permission/i);
    chmodSync(join(dir, "shut"), 0o755);
    const listed = await r.changes(dir, nobody);
    assert.equal(listed.state === "ready" && listed.files.find((f) => f.path === "peek.txt")?.added, 1);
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
});
