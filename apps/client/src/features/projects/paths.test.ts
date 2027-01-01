import assert from "node:assert/strict";
import { test } from "node:test";
import type { Project, Workspace } from "@suco/protocol/client";
import { workspace } from "../../stores/testFixtures.ts";
import { findTakenProject, folderName, isFolderUrl, pastedPath, pathOfFileUrl } from "./paths.ts";

test("a dropped folder's file URL becomes its path", () => {
  assert.equal(pathOfFileUrl("file:///Users/me/My%20App/"), "/Users/me/My App");
  assert.equal(pathOfFileUrl("file://localhost/tmp/x"), "/tmp/x");
  assert.equal(pathOfFileUrl("https://example.com/x"), null);
  assert.equal(pathOfFileUrl("file:///bad%E0%A4"), null, "malformed escapes are refused, not thrown");
});

test("a folder's file URL ends with a slash; a file's does not", () => {
  assert.equal(isFolderUrl("file:///Users/me/code/static-web/"), true);
  assert.equal(isFolderUrl("file:///Users/me/notes.md"), false);
  assert.equal(isFolderUrl("https://example.com/docs/"), false);
});

test("a pasted path loses quotes, escapes and a trailing slash; ~ stays for the Host", () => {
  assert.equal(pastedPath("  '/Users/me/My App/'  "), "/Users/me/My App");
  assert.equal(pastedPath("/Users/me/My\\ App"), "/Users/me/My App");
  assert.equal(pastedPath("~/code/app/"), "~/code/app");
  assert.equal(pastedPath("file:///tmp/a%20b"), "/tmp/a b");
  assert.equal(pastedPath("   "), null);
  assert.equal(pastedPath("/"), "/");
});

test("a project is named after its folder", () => {
  assert.equal(folderName("/Users/me/suco/"), "suco");
  assert.equal(folderName("~"), "~");
  assert.equal(folderName("/"), "/");
});

test("findTakenProject resolves by Host error id first and falls back to exact unique workspace path matching", () => {
  const projA: Project = { id: "proj-a", name: "App A", defaultWorkspaceId: "ws-a", createdAt: 1 };
  const projB: Project = { id: "proj-b", name: "Home Root", defaultWorkspaceId: "ws-b", createdAt: 2 };
  const projRoot: Project = { id: "proj-root", name: "Root", defaultWorkspaceId: "ws-root", createdAt: 3 };
  const projRepo: Project = { id: "proj-repo", name: "Repo", defaultWorkspaceId: "ws-repo", createdAt: 4 };
  const projRepoSpace: Project = {
    id: "proj-repo-space",
    name: "Repo Space",
    defaultWorkspaceId: "ws-repo-space",
    createdAt: 5,
  };
  const wsA: Workspace = { ...workspace, id: "ws-a", projectId: "proj-a", path: "/Users/me/code/my app" };
  const wsB: Workspace = { ...workspace, id: "ws-b", projectId: "proj-b", path: "/Users/me" };
  const wsRoot: Workspace = { ...workspace, id: "ws-root", projectId: "proj-root", path: "/" };
  const wsRepo: Workspace = { ...workspace, id: "ws-repo", projectId: "proj-repo", path: "/repo" };
  const wsRepoSpace: Workspace = { ...workspace, id: "ws-repo-space", projectId: "proj-repo-space", path: "/repo " };

  const projects = new Map([
    [projA.id, projA],
    [projB.id, projB],
    [projRoot.id, projRoot],
    [projRepo.id, projRepo],
    [projRepoSpace.id, projRepoSpace],
  ]);
  const workspaces = new Map([
    [wsA.id, wsA],
    [wsB.id, wsB],
    [wsRoot.id, wsRoot],
    [wsRepo.id, wsRepo],
    [wsRepoSpace.id, wsRepoSpace],
  ]);

  // 1. Matches by project id reported in Host error message even when input path differs (e.g. symlink).
  assert.equal(
    findTakenProject(projects, workspaces, "/tmp/link-to-a", "/Users/me/code/my app is already project proj-a"),
    projA,
  );

  // 2. Unknown project id in error message falls back to workspace path match with ~ expansion and trailing slash trim.
  assert.equal(
    findTakenProject(projects, workspaces, "~/code/my app/", "/x is already project stale-id", "/Users/me/"),
    projA,
  );

  // 3. No error message falls back to ~ matching homeDir directly.
  assert.equal(findTakenProject(projects, workspaces, "~", undefined, "/Users/me"), projB);

  // 4. Root directory "/" and trailing slashes match accurately.
  assert.equal(findTakenProject(projects, workspaces, "/", undefined, "/Users/me"), projRoot);
  assert.equal(findTakenProject(projects, workspaces, "/repo///", undefined, "/Users/me"), projRepo);

  // 5. Meaningful trailing spaces in directory names are NEVER trimmed or confused.
  assert.equal(findTakenProject(projects, workspaces, "/repo", undefined, "/Users/me"), projRepo);
  assert.equal(findTakenProject(projects, workspaces, "/repo ", undefined, "/Users/me"), projRepoSpace);
  assert.equal(findTakenProject(projects, workspaces, "/repo /", undefined, "/Users/me"), projRepoSpace);
  assert.equal(findTakenProject(projects, workspaces, " /repo", undefined, "/Users/me"), null);

  // 6. Error message is not trimmed, so a trailing space in a protocol-valid id does not mis-hit another project id.
  const projP: Project = { id: "p", name: "P", defaultWorkspaceId: "ws-p0", createdAt: 1 };
  const projPSpace: Project = { id: "p ", name: "P Space", defaultWorkspaceId: "ws-p1", createdAt: 2 };
  const spaceIdProjects = new Map([
    [projP.id, projP],
    [projPSpace.id, projPSpace],
  ]);
  const spaceIdWorkspaces = new Map([
    ["ws-p0", { ...workspace, id: "ws-p0", projectId: "p", path: "/repo0" }],
    ["ws-p1", { ...workspace, id: "ws-p1", projectId: "p ", path: "/repo1" }],
  ]);
  assert.equal(
    findTakenProject(spaceIdProjects, spaceIdWorkspaces, "/repo1", "/repo1 is already project p "),
    projPSpace,
  );

  // 7. Ambiguous fallback (multiple projects resolving to the same path) returns null instead of picking arbitrarily.
  const dup1: Project = { id: "dup-1", name: "Dup 1", defaultWorkspaceId: "ws-d1", createdAt: 1 };
  const dup2: Project = { id: "dup-2", name: "Dup 2", defaultWorkspaceId: "ws-d2", createdAt: 2 };
  const dupProjects = new Map([
    [dup1.id, dup1],
    [dup2.id, dup2],
  ]);
  const dupWorkspaces = new Map([
    ["ws-d1", { ...workspace, id: "ws-d1", projectId: "dup-1", path: "/shared" }],
    ["ws-d2", { ...workspace, id: "ws-d2", projectId: "dup-2", path: "/shared/" }],
  ]);
  assert.equal(findTakenProject(dupProjects, dupWorkspaces, "/shared"), null);

  // 8. Returns null when neither error id nor workspace path matches.
  assert.equal(findTakenProject(projects, workspaces, "/Users/me/other", "unrelated", "/Users/me"), null);
});
