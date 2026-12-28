import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import type { Workspace } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { hasSensitiveSegment, resolveWorkspaceFile } from "./resolveFile.ts";
import { WorkspaceFileAccess } from "./workspaceFileAccess.ts";

function setupWorkspace(t: test.TestContext) {
  const base = realpathSync.native(makeTempDir("suco-resolve-file-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const homeDir = join(base, "home");
  const resourcesRoot = join(homeDir, ".suco", "resources");
  const wsPath = join(homeDir, ".suco", "worktrees", "env-1", "wt-1");
  mkdirSync(resourcesRoot, { recursive: true });
  mkdirSync(wsPath, { recursive: true });

  const workspace: Workspace = {
    id: "wt-1",
    environmentId: randomUUID(),
    projectId: "proj-1",
    kind: "local",
    path: wsPath,
    version: 1,
    managed: false,
    deliveryState: "active",
    sourceWorkspaceId: null,
    branch: null,
    baseRef: null,
    checkoutId: null,
    createdAt: 1,
    updatedAt: 1,
  };
  const access = new WorkspaceFileAccess(resourcesRoot);
  access.observe(workspace);
  const bound = access.bind(workspace);
  return { base, homeDir, resourcesRoot, wsPath, workspace, access, bound };
}

test("resolves relative, ./, file:///, ~/ worktree paths, and outside_workspace paths", (t) => {
  const { homeDir, resourcesRoot, wsPath, bound } = setupWorkspace(t);
  mkdirSync(join(wsPath, "docs"), { recursive: true });
  mkdirSync(join(wsPath, "src", "nested"), { recursive: true });
  writeFileSync(join(wsPath, "README.md"), "root");
  writeFileSync(join(wsPath, "docs", "my guide.md"), "guide");
  writeFileSync(join(wsPath, "src", "nested", "demo.ts"), "export const x = 1;");

  const opts = { bound, resourcesRoot, homeDir, allowOutsideWorkspace: true };

  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: "README.md" }), {
    status: "resolved",
    repoPath: "README.md",
    absolutePath: join(wsPath, "README.md"),
  });
  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: "./src/nested/demo.ts" }), {
    status: "resolved",
    repoPath: "src/nested/demo.ts",
    absolutePath: join(wsPath, "src", "nested", "demo.ts"),
  });
  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: `file://${join(wsPath, "docs", "my%20guide.md")}` }), {
    status: "resolved",
    repoPath: "docs/my guide.md",
    absolutePath: join(wsPath, "docs", "my guide.md"),
  });
  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: "~/.suco/worktrees/env-1/wt-1/src/nested/demo.ts" }), {
    status: "resolved",
    repoPath: "src/nested/demo.ts",
    absolutePath: join(wsPath, "src", "nested", "demo.ts"),
  });
  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: "~/Desktop/notes.md" }), {
    status: "outside_workspace",
    absolutePath: join(homeDir, "Desktop", "notes.md"),
  });
  // Missing file inside the workspace must stay missing, never outside_workspace.
  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: "~/.suco/worktrees/env-1/wt-1/does-not-exist.ts" }), {
    status: "missing",
  });
});

test("workspace-only resolution rejects external paths before realpath and still accepts ~/ inside", (t) => {
  const { homeDir, resourcesRoot, wsPath, bound } = setupWorkspace(t);
  const opts = { bound, homeDir, resourcesRoot };
  const file = join(wsPath, "inside.txt");
  writeFileSync(file, "workspace");
  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: `~/${relative(homeDir, file)}` }), {
    status: "resolved",
    repoPath: "inside.txt",
    absolutePath: file,
  });
  const realpath = t.mock.method(realpathSync, "native");
  for (const rawPath of ["~/Desktop/notes.md", "~/.ssh/id_rsa", `file://${wsPath}/../outside.txt`]) {
    assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath }), { status: "missing" });
  }
  assert.equal(realpath.mock.callCount(), 0);
});

test("requires exact workspace paths and never guesses nested bare filenames or partial suffixes", (t) => {
  const { homeDir, resourcesRoot, wsPath, bound } = setupWorkspace(t);
  mkdirSync(join(wsPath, "src", "nested"), { recursive: true });
  mkdirSync(join(wsPath, "a"), { recursive: true });
  mkdirSync(join(wsPath, "b"), { recursive: true });
  writeFileSync(join(wsPath, "src", "nested", "demo.ts"), "demo");
  writeFileSync(join(wsPath, "a", "dup.ts"), "dup a");
  writeFileSync(join(wsPath, "b", "dup.ts"), "dup b");

  const opts = { bound, resourcesRoot, homeDir, allowOutsideWorkspace: true };

  // Exact relative path resolves.
  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: "src/nested/demo.ts" }), {
    status: "resolved",
    repoPath: "src/nested/demo.ts",
    absolutePath: join(wsPath, "src", "nested", "demo.ts"),
  });

  // Bare filenames and partial suffixes never search across subdirectories.
  for (const guess of ["demo.ts", "nested/demo.ts", "dup.ts", "nonexistent_xyz.ts"]) {
    assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: guess }), { status: "missing" }, guess);
  }
});

test("enforces security boundaries: rejects symlinks, hardlinks, nested .git, sensitive paths, .. segments, and resource store", (t) => {
  const { base, homeDir, resourcesRoot, wsPath, bound } = setupWorkspace(t);
  const outsideFile = join(base, "secret.txt");
  writeFileSync(outsideFile, "secret");

  writeFileSync(join(wsPath, "orig.txt"), "orig");
  linkSync(join(wsPath, "orig.txt"), join(wsPath, "hardlink.txt"));
  symlinkSync(outsideFile, join(wsPath, "sym-out.txt"));
  mkdirSync(join(wsPath, "subrepo", ".git"), { recursive: true });
  writeFileSync(join(wsPath, "subrepo", "inner.ts"), "inner");
  writeFileSync(join(resourcesRoot, "managed.txt"), "managed");
  mkdirSync(join(wsPath, ".ssh"), { recursive: true });
  writeFileSync(join(wsPath, ".ssh", "id_rsa"), "key");

  const opts = {
    allowOutsideWorkspace: true,
    bound,
    resourcesRoot,
    homeDir,
  };

  for (const blocked of [
    "sym-out.txt",
    "hardlink.txt",
    "subrepo/inner.ts",
    "inner.ts",
    ".ssh/id_rsa",
    "~/.ssh/id_rsa",
    "~/.aws/credentials",
    "~/.gnupg/secring.gpg",
    join(resourcesRoot, "managed.txt"),
    "~/.suco/resources/managed.txt",
    "../secret.txt",
    "~/../secret.txt",
    `${wsPath}/../secret.txt`,
    `file://${wsPath}/../secret.txt`,
  ]) {
    assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: blocked }), { status: "missing" }, blocked);
  }
  assert.equal(hasSensitiveSegment(".SSH/id_rsa", "darwin"), true);
  assert.equal(hasSensitiveSegment("nested/.AWS/credentials", "darwin"), true);
  assert.equal(hasSensitiveSegment(".GNUPG/secring.gpg", "darwin"), true);
  assert.equal(hasSensitiveSegment(".SSH/id_rsa", "linux"), false);
  assert.equal(hasSensitiveSegment("src/app.ts", "darwin"), false);
});

test("normalizes case-mismatched exact paths to disk realpath on case-insensitive macOS APFS", (t) => {
  if (process.platform !== "darwin") return;
  const { homeDir, resourcesRoot, wsPath, bound } = setupWorkspace(t);
  mkdirSync(join(wsPath, "Src"), { recursive: true });
  const target = join(wsPath, "Src", "DemoFile.ts");
  writeFileSync(target, "export const ok = true;");
  const altProbe = lstatSync(join(wsPath, "src", "demofile.ts"), { throwIfNoEntry: false });
  if (!altProbe) return; // Skip on case-sensitive macOS volume.

  const opts = {
    allowOutsideWorkspace: true,
    bound,
    resourcesRoot,
    homeDir,
  };

  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: "src/demofile.ts" }), {
    status: "resolved",
    repoPath: "Src/DemoFile.ts",
    absolutePath: target,
  });
  // Bare nested filename does not search subdirectories even on case-insensitive APFS.
  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: "demofile.ts" }), {
    status: "missing",
  });
  const tildeLower = `~/${relative(homeDir, target).toLowerCase()}`;
  assert.deepEqual(resolveWorkspaceFile({ ...opts, rawPath: tildeLower }), {
    status: "resolved",
    repoPath: "Src/DemoFile.ts",
    absolutePath: target,
  });
});

test("blocks symlink loops (fail-closed), macOS case-variant uncreated resourcesRoot, uppercase FILE://, and external symlinks into workspace", (t) => {
  const { base, homeDir, wsPath, bound } = setupWorkspace(t);
  const uncreatedResourcesRoot = join(homeDir, ".suco", "uncreated-resources");
  const loopA = join(base, "loop-a");
  const loopB = join(base, "loop-b");
  symlinkSync(loopB, loopA);
  symlinkSync(loopA, loopB);

  // Symlink cycle must fail closed as missing, never outside_workspace.
  assert.deepEqual(
    resolveWorkspaceFile({
      bound,
      rawPath: loopA,
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
    }),
    { status: "missing" },
  );

  // Case-variant path inside uncreated resourcesRoot on darwin must still be blocked.
  assert.deepEqual(
    resolveWorkspaceFile({
      bound,
      rawPath: join(homeDir, ".SUCO", "UNCREATED-RESOURCES", "staged", "secret.txt"),
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
      platform: "darwin",
    }),
    { status: "missing" },
  );

  // Uppercase FILE:// scheme strips cleanly.
  const ext = join(base, "upper-scheme.txt");
  writeFileSync(ext, "ok");
  assert.deepEqual(
    resolveWorkspaceFile({
      bound,
      rawPath: `FILE://${ext}`,
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
    }),
    { status: "outside_workspace", absolutePath: ext },
  );

  // External symlink whose physical target falls inside the current workspace must be rejected, never outside_workspace.
  mkdirSync(join(wsPath, "x"), { recursive: true });
  const wsPrivate = join(wsPath, "x", "dup.log");
  writeFileSync(wsPrivate, "1");
  const extLinkIntoWs = join(base, "ext-into-ws.log");
  symlinkSync(wsPrivate, extLinkIntoWs);
  assert.deepEqual(
    resolveWorkspaceFile({
      bound,
      rawPath: extLinkIntoWs,
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
    }),
    { status: "missing" },
  );

  // Non-local file:// authority must be rejected instead of falling through as a workspace relative path.
  assert.deepEqual(
    resolveWorkspaceFile({
      bound,
      rawPath: "file://other-host/x/dup.log",
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
    }),
    { status: "missing" },
  );
  assert.deepEqual(
    resolveWorkspaceFile({
      bound,
      rawPath: "file:x/dup.log",
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
    }),
    { status: "missing" },
  );
});
