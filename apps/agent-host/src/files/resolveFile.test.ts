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

test("resolves relative, ./, file:///, ~/ worktree paths, and outside_workspace paths", async (t) => {
  const { homeDir, resourcesRoot, wsPath, bound } = setupWorkspace(t);
  mkdirSync(join(wsPath, "docs"), { recursive: true });
  mkdirSync(join(wsPath, "src", "nested"), { recursive: true });
  writeFileSync(join(wsPath, "README.md"), "root");
  writeFileSync(join(wsPath, "docs", "my guide.md"), "guide");
  writeFileSync(join(wsPath, "src", "nested", "demo.ts"), "export const x = 1;");

  const opts = { bound, resourcesRoot, homeDir, allowOutsideWorkspace: true };

  assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath: "README.md" }), {
    status: "resolved",
    repoPath: "README.md",
    absolutePath: join(wsPath, "README.md"),
  });
  assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath: "./src/nested/demo.ts" }), {
    status: "resolved",
    repoPath: "src/nested/demo.ts",
    absolutePath: join(wsPath, "src", "nested", "demo.ts"),
  });
  assert.deepEqual(
    await resolveWorkspaceFile({ ...opts, rawPath: `file://${join(wsPath, "docs", "my%20guide.md")}` }),
    {
      status: "resolved",
      repoPath: "docs/my guide.md",
      absolutePath: join(wsPath, "docs", "my guide.md"),
    },
  );
  assert.deepEqual(
    await resolveWorkspaceFile({ ...opts, rawPath: "~/.suco/worktrees/env-1/wt-1/src/nested/demo.ts" }),
    {
      status: "resolved",
      repoPath: "src/nested/demo.ts",
      absolutePath: join(wsPath, "src", "nested", "demo.ts"),
    },
  );
  assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath: "~/Desktop/notes.md" }), {
    status: "outside_workspace",
    absolutePath: join(homeDir, "Desktop", "notes.md"),
  });
  // Missing file inside the workspace must stay missing, never outside_workspace.
  assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath: "~/.suco/worktrees/env-1/wt-1/does-not-exist.ts" }), {
    status: "missing",
  });
});

test("workspace-only resolution rejects external paths before realpath and still accepts ~/ inside", async (t) => {
  const { homeDir, resourcesRoot, wsPath, bound } = setupWorkspace(t);
  const opts = { bound, homeDir, resourcesRoot };
  const file = join(wsPath, "inside.txt");
  writeFileSync(file, "workspace");
  assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath: `~/${relative(homeDir, file)}` }), {
    status: "resolved",
    repoPath: "inside.txt",
    absolutePath: file,
  });
  const realpath = t.mock.method(realpathSync, "native");
  for (const rawPath of ["~/Desktop/notes.md", "~/.ssh/id_rsa", `file://${wsPath}/../outside.txt`]) {
    assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath }), { status: "missing" });
  }
  assert.equal(realpath.mock.callCount(), 0);
});

test("bare filename disambiguates via thread touches first, then workspace index, and reports ambiguous/missing", async (t) => {
  const { homeDir, resourcesRoot, wsPath, bound } = setupWorkspace(t);
  mkdirSync(join(wsPath, "src", "nested"), { recursive: true });
  mkdirSync(join(wsPath, "a"), { recursive: true });
  mkdirSync(join(wsPath, "b"), { recursive: true });
  writeFileSync(join(wsPath, "src", "nested", "demo.ts"), "demo");
  writeFileSync(join(wsPath, "a", "dup.ts"), "dup a");
  writeFileSync(join(wsPath, "b", "dup.ts"), "dup b");

  const indexed = ["src/nested/demo.ts", "a/dup.ts", "b/dup.ts"];
  const listWorkspaceFiles = async () => ({ paths: indexed, bound });

  // Unique match via index
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "demo.ts",
      resourcesRoot,
      homeDir,
      threadPaths: () => [],
      listWorkspaceFiles,
    }),
    {
      status: "resolved",
      repoPath: "src/nested/demo.ts",
      absolutePath: join(wsPath, "src", "nested", "demo.ts"),
    },
  );

  // Thread-touched unique match breaks workspace ambiguity
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "dup.ts",
      resourcesRoot,
      homeDir,
      threadPaths: () => ["a/dup.ts"],
      listWorkspaceFiles,
    }),
    {
      status: "resolved",
      repoPath: "a/dup.ts",
      absolutePath: join(wsPath, "a", "dup.ts"),
    },
  );

  // No unique thread touch -> ambiguous across workspace
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "dup.ts",
      resourcesRoot,
      homeDir,
      threadPaths: () => [],
      listWorkspaceFiles,
    }),
    {
      status: "ambiguous",
      query: "dup.ts",
      count: 2,
      candidates: ["a/dup.ts", "b/dup.ts"],
    },
  );

  // Zero matches -> missing
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "nonexistent_xyz.ts",
      resourcesRoot,
      homeDir,
      threadPaths: () => [],
      listWorkspaceFiles,
    }),
    { status: "missing" },
  );
});

test("enforces security boundaries: rejects symlinks, hardlinks, nested .git, sensitive paths, and resource store", async (t) => {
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
    threadPaths: () => ["sym-out.txt", "hardlink.txt", "subrepo/inner.ts", ".ssh/id_rsa"],
    listWorkspaceFiles: async () => ({
      paths: ["sym-out.txt", "hardlink.txt", "subrepo/inner.ts", ".ssh/id_rsa"],
      bound,
    }),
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
  ]) {
    assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath: blocked }), { status: "missing" }, blocked);
  }
  assert.equal(hasSensitiveSegment(".SSH/id_rsa", "darwin"), true);
  assert.equal(hasSensitiveSegment("nested/.AWS/credentials", "darwin"), true);
  assert.equal(hasSensitiveSegment(".GNUPG/secring.gpg", "darwin"), true);
  assert.equal(hasSensitiveSegment(".SSH/id_rsa", "linux"), false);
  assert.equal(hasSensitiveSegment("src/app.ts", "darwin"), false);
});

test("normalizes case-mismatched paths to disk realpath on case-insensitive macOS APFS", async (t) => {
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
    listWorkspaceFiles: async () => ({ paths: ["Src/DemoFile.ts"], bound }),
  };

  assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath: "src/demofile.ts" }), {
    status: "resolved",
    repoPath: "Src/DemoFile.ts",
    absolutePath: target,
  });
  assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath: "demofile.ts" }), {
    status: "resolved",
    repoPath: "Src/DemoFile.ts",
    absolutePath: target,
  });
  const tildeLower = `~/${relative(homeDir, target).toLowerCase()}`;
  assert.deepEqual(await resolveWorkspaceFile({ ...opts, rawPath: tildeLower }), {
    status: "resolved",
    repoPath: "Src/DemoFile.ts",
    absolutePath: target,
  });
});
