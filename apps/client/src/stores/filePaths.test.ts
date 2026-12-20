import assert from "node:assert/strict";
import { posix } from "node:path";
import { test } from "node:test";
import { fallbackFileCopyTargets, relativePosixPath, resolveEditorPath, workspaceAbsolutePath } from "./filePaths.ts";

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

test("relativePosixPath computes inside, sibling, home-external, and macOS /private relative paths accurately", () => {
  assert.equal(
    relativePosixPath("/Users/alice/work/suco", "/Users/alice/work/suco/apps/App.tsx", { darwin: true }),
    "apps/App.tsx",
  );
  assert.equal(
    relativePosixPath("/Users/alice/work/suco/", "/Users/alice/work/other/manifest.yaml", { darwin: true }),
    "../other/manifest.yaml",
  );
  assert.equal(
    relativePosixPath("/Users/alice/Documents/ai/suco", "/Users/alice/.gemini/config/skills.json", { darwin: true }),
    "../../../.gemini/config/skills.json",
  );
  assert.equal(
    relativePosixPath("/var/folders/x/ws", "/private/var/folders/x/ws/src/a.ts", { darwin: true }),
    "src/a.ts",
  );
  // Bidirectional cross-root checks for macOS /private/var and /tmp physical paths:
  const fromPrivateVar = relativePosixPath("/private/var/folders/ws", "/Users/alice/skills.json", { darwin: true });
  assert.equal(fromPrivateVar, "../../../../Users/alice/skills.json");
  assert.equal(posix.resolve("/private/var/folders/ws", fromPrivateVar!), "/Users/alice/skills.json");

  const toPrivateTmp = relativePosixPath("/Users/alice/work/suco", "/tmp/report.md", { darwin: true });
  assert.equal(toPrivateTmp, "../../../../private/tmp/report.md");
  assert.equal(posix.resolve("/Users/alice/work/suco", toPrivateTmp!), "/private/tmp/report.md");

  // Non-macOS keeps /tmp and /var untouched (no synthetic /private prefix).
  const linuxTmp = relativePosixPath("/tmp/ws", "/home/alice/notes.md", { darwin: false });
  assert.equal(linuxTmp, "../../home/alice/notes.md");
  assert.equal(posix.resolve("/tmp/ws", linuxTmp!), "/home/alice/notes.md");

  assert.equal(relativePosixPath("/Users/alice/work/suco", "/Users/alice/work/suco"), ".");
  assert.equal(relativePosixPath(null, "/Users/alice/a.ts"), null);
  assert.equal(relativePosixPath("relative/base", "/Users/alice/a.ts"), null);
  assert.equal(relativePosixPath("/Users/alice/work/suco", "relative/target.ts"), null);
});
