import assert from "node:assert/strict";
import { test } from "node:test";
import { patchLines, quoteLines } from "./changes.ts";
import { diffSidePaths, findDiffMatches } from "./diffSearch.ts";

const lines = patchLines(
  [
    "--- a/Hit",
    "+++ b/Hit",
    "@@ -8,2 +8,3 @@ Hit",
    " Hit",
    "-😀HiT",
    "+hit hit",
    "+extra",
    "@@ -30 +31 @@",
    " hit",
  ].join("\n"),
);

test("unified search skips headers, counts context once and keeps both sides in patch order", () => {
  assert.deepEqual(findDiffMatches(lines, "hit"), [
    { side: "new", line: 7, start: 0, end: 3 },
    { side: "old", line: 8, start: 2, end: 5 },
    { side: "new", line: 8, start: 0, end: 3 },
    { side: "new", line: 8, start: 4, end: 7 },
    { side: "new", line: 30, start: 0, end: 3 },
  ]);
});

test("gutter and annotation indices count only lines shown on their side, even across gaps", () => {
  assert.deepEqual(lines.numbers.old, [8, 9, 30]);
  assert.deepEqual(lines.numbers.new, [8, 9, 10, 31]);
  assert.equal(quoteLines(lines, "old", lines.numbers.old[1]!, lines.numbers.old[2]!), "😀HiT\nhit");
  assert.equal(lines.numbers.new.indexOf(31), 3);
  assert.equal(lines.numbers.new.indexOf(25), -1);
});

test("search is literal and confined to the supplied patch lines", () => {
  const added = patchLines("@@ -0,0 +1 @@\n+ [x].*\n");
  assert.deepEqual(findDiffMatches(added, " [x].*"), [{ side: "new", line: 0, start: 0, end: 6 }]);
  assert.deepEqual(findDiffMatches(added, ""), []);
  assert.deepEqual(findDiffMatches(added, "absent"), []);
  assert.deepEqual(findDiffMatches(patchLines("@@ -33 +0,0 @@\n-last\n"), "last"), [
    { side: "old", line: 32, start: 0, end: 4 },
  ]);
});

test("normal and renamed patches use the native file path on both sides", () => {
  for (const status of ["modified", "renamed", "added", "deleted"]) {
    const path = "project/src/new.ts";
    assert.deepEqual(diffSidePaths([{ status, path }]), { old: path, new: path });
  }
  assert.equal(diffSidePaths([]), null);
});

test("a rewritten rename targets the native file on each side, regardless of Git's file order", () => {
  const old = { status: "deleted", path: "project/old name.txt" };
  const added = { status: "added", path: "project/new.txt" };
  const patch = [
    "diff --git a/project/new.txt b/project/new.txt",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/project/new.txt",
    "@@ -0,0 +1 @@",
    "+new hit",
    "diff --git a/project/old name.txt b/project/old name.txt",
    "deleted file mode 100644",
    "--- a/project/old name.txt",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-first",
    "-old hit",
  ].join("\n");
  const matches = findDiffMatches(patchLines(patch), "hit");
  for (const files of [
    [added, old],
    [old, added],
  ]) {
    const paths = diffSidePaths(files);
    assert.ok(paths);
    assert.deepEqual(
      matches.map(({ side, line }) => [paths[side], line]),
      [
        ["project/new.txt", 0],
        ["project/old name.txt", 1],
      ],
    );
  }
});
