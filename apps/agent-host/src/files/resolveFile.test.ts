import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import type { Workspace } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { extractMentionedPaths, hasSensitiveSegment, resolveWorkspaceFile } from "./resolveFile.ts";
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

test("resolves partial workspace suffixes and external bare/relative paths from thread context on local desktop", async (t) => {
  const { base, homeDir, resourcesRoot, wsPath, bound } = setupWorkspace(t);
  mkdirSync(join(wsPath, "apps", "host", "antigravity"), { recursive: true });
  mkdirSync(join(wsPath, "apps", "host", "codex"), { recursive: true });
  writeFileSync(join(wsPath, "apps", "host", "antigravity", "skills.ts"), "export const a = 1;");
  writeFileSync(join(wsPath, "apps", "host", "codex", "skills.ts"), "export const b = 2;");

  const extSkill = join(homeDir, ".agents", "skills", "task-notes", "SKILL.md");
  const extSkill2 = join(homeDir, ".agents", "skills", "other", "SKILL.md");
  const extManifest = join(base, "skills-hub", "manifest.yaml");
  const extPendingConfig = join(homeDir, ".gemini", "config", "skills.json");
  mkdirSync(join(homeDir, ".agents", "skills", "task-notes"), { recursive: true });
  mkdirSync(join(homeDir, ".agents", "skills", "other"), { recursive: true });
  mkdirSync(join(base, "skills-hub"), { recursive: true });
  writeFileSync(extSkill, "# task-notes");
  writeFileSync(extSkill2, "# other");
  writeFileSync(extManifest, "name: hub");

  const listWorkspaceFiles = async () => ({
    paths: ["apps/host/antigravity/skills.ts", "apps/host/codex/skills.ts"],
    bound,
  });

  // Partial relative path inside workspace resolves uniquely via index.
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "antigravity/skills.ts",
      allowOutsideWorkspace: true,
      resourcesRoot,
      homeDir,
      listWorkspaceFiles,
    }),
    {
      status: "resolved",
      repoPath: "apps/host/antigravity/skills.ts",
      absolutePath: join(wsPath, "apps", "host", "antigravity", "skills.ts"),
    },
  );

  // External bare filename and relative suffix resolve via tool-touched threadPaths on local desktop.
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "SKILL.md",
      allowOutsideWorkspace: true,
      resourcesRoot,
      homeDir,
      threadPaths: () => [extSkill, extManifest],
      listWorkspaceFiles,
    }),
    { status: "outside_workspace", absolutePath: extSkill },
  );
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "skills-hub/manifest.yaml",
      allowOutsideWorkspace: true,
      resourcesRoot,
      homeDir,
      threadPaths: () => [extSkill, extManifest],
      listWorkspaceFiles,
    }),
    { status: "outside_workspace", absolutePath: extManifest },
  );

  // External bare filename mentioned in messages (even before file creation) resolves uniquely via externalMentionedPaths.
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "skills.json",
      allowOutsideWorkspace: true,
      resourcesRoot,
      homeDir,
      threadPaths: () => [],
      externalMentionedPaths: () => ["~/.gemini/config/skills.json"],
      listWorkspaceFiles,
    }),
    { status: "outside_workspace", absolutePath: extPendingConfig },
  );

  // Multiple distinct existing external matches stay missing rather than guessing the wrong file.
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "SKILL.md",
      allowOutsideWorkspace: true,
      resourcesRoot,
      homeDir,
      threadPaths: () => [extSkill, extSkill2],
      externalMentionedPaths: () => [extSkill],
      listWorkspaceFiles,
    }),
    { status: "missing" },
  );

  // Workspace match always takes priority over external thread paths with the same basename.
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "skills.ts",
      allowOutsideWorkspace: true,
      resourcesRoot,
      homeDir,
      threadPaths: () => [join(base, "elsewhere", "skills.ts")],
      listWorkspaceFiles,
    }),
    {
      status: "ambiguous",
      query: "skills.ts",
      count: 2,
      candidates: ["apps/host/antigravity/skills.ts", "apps/host/codex/skills.ts"],
    },
  );

  // Remote/non-bootstrap grants must never fall back to external thread or mentioned paths.
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "SKILL.md",
      allowOutsideWorkspace: false,
      resourcesRoot,
      homeDir,
      threadPaths: () => [extSkill],
      externalMentionedPaths: () => [extSkill],
      listWorkspaceFiles,
    }),
    { status: "missing" },
  );

  // Sensitive external paths in thread history remain blocked.
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "id_rsa",
      allowOutsideWorkspace: true,
      resourcesRoot,
      homeDir,
      threadPaths: () => ["~/.ssh/id_rsa", join(resourcesRoot, "secret.txt")],
      externalMentionedPaths: () => ["~/.ssh/id_rsa"],
      listWorkspaceFiles,
    }),
    { status: "missing" },
  );
});

test("extractMentionedPaths captures explicit home, absolute, and file:// paths without URLs or slash commands", () => {
  const sample = [
    "支持 `~/.gemini/config/skills.json`、`~/` 展开和 `~/.gemini/config/skills/` 目录。",
    "参见 [说明](file:///Users/cheney/My%20Docs/guide.md#L12-L20) 与 `/Users/cheney/文档/清单.yaml:4`。",
    "忽略 https://example.com/a/b/c.json、/review、foo/bar.ts、~/../secret.txt。",
  ].join("\n");
  assert.deepEqual(extractMentionedPaths(sample), [
    "file:///Users/cheney/My%20Docs/guide.md",
    "~/.gemini/config/skills.json",
    "/Users/cheney/文档/清单.yaml",
  ]);
});

test("blocks symlink loops (fail-closed), macOS case-variant uncreated resourcesRoot, uppercase FILE://, and ambiguous touched workspace files", async (t) => {
  const { base, homeDir, wsPath, bound } = setupWorkspace(t);
  const uncreatedResourcesRoot = join(homeDir, ".suco", "uncreated-resources");
  const loopA = join(base, "loop-a");
  const loopB = join(base, "loop-b");
  symlinkSync(loopB, loopA);
  symlinkSync(loopA, loopB);

  // Symlink cycle must fail closed as missing, never outside_workspace.
  assert.deepEqual(
    await resolveWorkspaceFile({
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
    await resolveWorkspaceFile({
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
    await resolveWorkspaceFile({
      bound,
      rawPath: `FILE://${ext}`,
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
    }),
    { status: "outside_workspace", absolutePath: ext },
  );

  // Multiple touched workspace hits stay workspace-ambiguous even when a smaller index only contains one of them.
  mkdirSync(join(wsPath, "x"), { recursive: true });
  mkdirSync(join(wsPath, "y"), { recursive: true });
  writeFileSync(join(wsPath, "x", "dup.log"), "1");
  writeFileSync(join(wsPath, "y", "dup.log"), "2");
  const extDup = join(base, "dup.log");
  writeFileSync(extDup, "3");
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "dup.log",
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
      threadPaths: () => ["x/dup.log", "y/dup.log", extDup],
      listWorkspaceFiles: async () => ({ paths: ["x/dup.log"], bound }),
    }),
    { status: "ambiguous", query: "dup.log", count: 2, candidates: ["x/dup.log", "y/dup.log"] },
  );

  // External symlink whose physical target falls inside the current workspace must be rejected, never outside_workspace.
  const wsPrivate = join(wsPath, "x", "dup.log");
  const extLinkIntoWs = join(base, "ext-into-ws.log");
  symlinkSync(wsPrivate, extLinkIntoWs);
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: extLinkIntoWs,
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
    }),
    { status: "missing" },
  );
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "ext-into-ws.log",
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
      threadPaths: () => [extLinkIntoWs],
      listWorkspaceFiles: async () => ({ paths: [], bound }),
    }),
    { status: "missing" },
  );

  // Non-local file:// authority must be rejected instead of falling through as a workspace relative path.
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "file://other-host/x/dup.log",
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
    }),
    { status: "missing" },
  );
  assert.deepEqual(
    await resolveWorkspaceFile({
      bound,
      rawPath: "file:x/dup.log",
      allowOutsideWorkspace: true,
      resourcesRoot: uncreatedResourcesRoot,
      homeDir,
    }),
    { status: "missing" },
  );
});

test("extractMentionedPaths preserves spaces, percent-encoded markdown links, escaped spaces, and literal % without truncation", () => {
  const sample = [
    'cat "/Users/alice/My Docs/skills-hub/manifest.yaml"',
    "cat /Users/alice/My\\ Docs/notes/plan.md",
    "[guide](/Users/alice/My%20Docs/skills.json#L8)",
    'edit "/Users/alice/report%23final.md"',
    "raw unquoted /Users/alice/My%20Docs/ignored-fragment.txt",
  ].join("\n");
  assert.deepEqual(extractMentionedPaths(sample), [
    "/Users/alice/My Docs/skills.json",
    "/Users/alice/My Docs/skills-hub/manifest.yaml",
    "/Users/alice/report%23final.md",
    "/Users/alice/My Docs/notes/plan.md",
  ]);
});
