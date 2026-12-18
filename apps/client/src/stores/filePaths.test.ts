import assert from "node:assert/strict";
import { test } from "node:test";
import { fallbackFileCopyTargets, resolveEditorPath, workspaceAbsolutePath } from "./filePaths.ts";

test("workspaceAbsolutePath and resolveEditorPath handle absolute, relative, and ~/ paths", () => {
  assert.equal(
    workspaceAbsolutePath("/Users/a/.suco/worktrees/e/w/", "src/a.ts"),
    "/Users/a/.suco/worktrees/e/w/src/a.ts",
  );
  assert.equal(workspaceAbsolutePath(null, "src/a.ts"), null);
  assert.equal(workspaceAbsolutePath("", "src/a.ts"), null);

  assert.equal(resolveEditorPath("/abs/path.ts", null), "/abs/path.ts");
  assert.equal(resolveEditorPath("src/a.ts", "/Users/alice/proj/"), "/Users/alice/proj/src/a.ts");
  assert.equal(resolveEditorPath("./src/a.ts", "/Users/alice/proj"), "/Users/alice/proj/src/a.ts");
  assert.equal(
    resolveEditorPath("~/.suco/worktrees/e/w/a.ts", "/Users/alice/.suco/worktrees/e/w"),
    "/Users/alice/.suco/worktrees/e/w/a.ts",
  );
  assert.equal(resolveEditorPath("~/Desktop/note.md", "/home/bob/repo"), "/home/bob/Desktop/note.md");
  assert.equal(resolveEditorPath("~/Desktop/note.md", null), null);
  assert.equal(resolveEditorPath("~other/file.ts", "/Users/alice/proj"), null);
});

test("R1-5: fallbackFileCopyTargets joins props.folder for relative paths and avoids fabricating paths when folder is null", () => {
  assert.deepEqual(fallbackFileCopyTargets("src/a.ts", "/Users/alice/proj", 12), {
    absolutePath: "/Users/alice/proj/src/a.ts:12",
    relativePath: "src/a.ts:12",
  });
  assert.deepEqual(fallbackFileCopyTargets("./src/a.ts", "/Users/alice/proj/"), {
    absolutePath: "/Users/alice/proj/src/a.ts",
    relativePath: "./src/a.ts",
  });
  assert.deepEqual(fallbackFileCopyTargets("src/a.ts", null, 8), {
    absolutePath: null,
    relativePath: "src/a.ts:8",
  });
  assert.deepEqual(fallbackFileCopyTargets("/abs/outside.ts", "/Users/alice/proj", 5), {
    absolutePath: "/abs/outside.ts:5",
    relativePath: null,
  });
  assert.deepEqual(fallbackFileCopyTargets("~/Desktop/note.md", "/Users/alice/proj"), {
    absolutePath: "/Users/alice/Desktop/note.md",
    relativePath: null,
  });
  assert.deepEqual(fallbackFileCopyTargets("~/Desktop/note.md", null, 3), {
    absolutePath: "~/Desktop/note.md:3",
    relativePath: null,
  });
});
