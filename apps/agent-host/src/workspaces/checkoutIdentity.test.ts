import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { CheckoutIdentity, type Workspace } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { assertManagedCheckout, fileKeys, overlap, resolveCheckout, writerOverlaps } from "./checkoutIdentity.ts";

test("physical checkout and file identities survive aliases but distinguish Worktrees and root replacements", async (t) => {
  const base = realpathSync(makeTempDir("suco-checkout-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const environmentId = randomUUID();
  const at = (path: string, kind: "local" | "worktree" | "scratch" = "local") =>
    CheckoutIdentity.parse(resolveCheckout({ environmentId, path, kind }));
  const repo = join(base, "repo"),
    app = join(repo, "app"),
    other = join(base, "linked");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", ...args], {
      cwd: repo,
      encoding: "utf8",
    });
  mkdirSync(app, { recursive: true });
  assert.equal(at(app).kind, "directory");
  git("init", "-q");
  writeFileSync(join(app, "a.ts"), "a");
  git("add", ".");
  git("commit", "-qm", "initial");
  git("worktree", "add", "-q", "--detach", other);
  const main = at(repo),
    linked = at(other, "worktree"),
    sub = at(app);
  assert.ok(main.kind === "git" && linked.kind === "git");
  assert.notEqual(main.checkoutId, linked.checkoutId);
  assert.notEqual(main.gitDir.realpath, linked.gitDir.realpath);
  assert.deepEqual(main.gitCommonDir, linked.gitCommonDir);
  assert.equal(main.checkoutId, sub.checkoutId);
  assert.equal(sub.subtreePrefix, "app");
  assert.ok(overlap(main, sub));
  assert.ok(!overlap(main, linked));
  assert.deepEqual(fileKeys(main, ["app/a.ts"]), fileKeys(sub, ["a.ts"]));
  assert.notDeepEqual(fileKeys(main, ["app/a.ts"]), fileKeys(linked, ["app/a.ts"]));
  assert.ok(!overlap(main, resolveCheckout({ environmentId: randomUUID(), path: repo, kind: "local" })));
  mkdirSync(join(repo, "apple"));
  assert.ok(!overlap(sub, at(join(repo, "apple"))));
  symlinkSync(app, join(base, "alias"));
  assert.deepEqual(at(join(base, "alias")), sub);
  assert.equal(await writerOverlaps(linked, sub), false);
  symlinkSync(app, join(other, "alias"));
  assert.equal(await writerOverlaps(linked, sub), true);
  assert.equal(fileKeys(linked, ["alias/gone/a.ts"])[0]!.physicalKey, fileKeys(sub, ["gone/a.ts"])[0]!.physicalKey);
  const same = existsSync(join(app, "A.ts"));
  assert.equal(fileKeys(sub, ["A.ts"])[0]!.fileKey === fileKeys(sub, ["a.ts"])[0]!.fileKey, same);
  writeFileSync(join(app, "é"), "e");
  assert.equal(
    fileKeys(sub, ["é"])[0]!.fileKey === fileKeys(sub, ["é".normalize("NFD")])[0]!.fileKey,
    existsSync(join(app, "é".normalize("NFD"))),
  );
  assert.equal(at(app, "scratch").kind, "directory");
  git("init", "-q", app);
  const nested = at(app);
  assert.notEqual(nested.checkoutId, main.checkoutId);
  assert.ok(overlap(nested, main));
  assert.equal(at(app, "scratch").kind, "git");
  assert.equal(fileKeys(nested, ["a.ts"])[0]!.physicalKey, fileKeys(main, ["app/a.ts"])[0]!.physicalKey);
  renameSync(app, app + "-old");
  mkdirSync(app);
  git("init", "-q", app);
  assert.notEqual(at(app).checkoutId, nested.checkoutId);
});

const key = (id: CheckoutIdentity, path: string) => fileKeys(id, [path])[0]!.physicalKey;

test("cross-volume links use the case rules of the physical destination, including missing suffixes", (t) => {
  const base = realpathSync(makeTempDir("suco-case-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const source = join(base, "Source"),
    target = join(base, "Target");
  mkdirSync(source);
  mkdirSync(target);
  writeFileSync(join(target, "Upper.txt"), "data");
  symlinkSync(target, join(source, "alias"));
  symlinkSync(source, join(target, "back"));
  const environmentId = randomUUID();
  const writer = resolveCheckout({ environmentId, path: source, kind: "local" });
  const reader = resolveCheckout({ environmentId, path: target, kind: "local" });
  // Simulate only alternate-case stat probes. Realpath, symlinks, files and missing parents
  // are real, so this also runs on machines with a single filesystem.
  const original = fs.lstatSync;
  const probe = t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (path === join(base, "source")) return original(source, options);
    if (path === join(base, "target")) return undefined;
    return original(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    probe.mock.restore();
    syncBuiltinESMExports();
  });
  for (const path of ["Upper.txt", "deleted/Upper.txt"]) {
    assert.equal(key(writer, "alias/" + path), key(reader, path));
  }
  assert.notEqual(key(writer, "alias/deleted/Upper.txt"), key(reader, "deleted/upper.txt"));
  assert.equal(key(reader, "back/deleted/Upper.txt"), key(writer, "deleted/upper.txt"));
});

test("a hard-linked mount-root entry cannot establish the volume case rules", (t) => {
  const base = realpathSync(makeTempDir("suco-probe-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const volume = join(base, "Volume");
  const root = join(volume, "123");
  mkdirSync(root, { recursive: true });
  const probe = join(volume, "Probe");
  writeFileSync(probe, "");
  // On a case-insensitive host the alternate spelling already points to the same inode.
  // Use a numeric extra name there so this is still a real multi-link file.
  const link = existsSync(join(volume, "probe")) ? join(volume, "456") : join(volume, "probe");
  fs.linkSync(probe, link);
  const workspace = resolveCheckout({ path: root, kind: "local", environmentId: randomUUID() });
  const original = fs.statSync;
  const mount = t.mock.method(fs, "statSync", (path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const info = original(path, options);
    return path === base ? { ...info, dev: -1n } : info;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mount.mock.restore();
    syncBuiltinESMExports();
  });
  assert.throws(() => key(workspace, "Upper.txt"), /unknown filesystem case rules/);
  mkdirSync(join(volume, "Reliable"));
  const before = key(workspace, "Upper.txt");
  rmSync(link);
  assert.equal(key(workspace, "Upper.txt"), before);
});

test("checkout metadata refuses links, oversized markers and non-regular files before reading", (t) => {
  const path = makeTempDir("suco-unsafe-checkout-");
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const marker = join(path, ".git");
  const run = () => resolveCheckout({ environmentId: randomUUID(), kind: "local", path });
  mkdirSync(join(marker, "objects"), { recursive: true });
  writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main");
  const common = join(marker, "commondir");
  writeFileSync(join(path, "common"), ".");
  symlinkSync(join(path, "common"), common);
  assert.throws(run, /regular/);
  rmSync(common);
  writeFileSync(common, ".".padEnd(65537, "\n"));
  assert.throws(run, /too large/);
  rmSync(common);
  execFileSync("mkfifo", [common]);
  assert.throws(run, /regular/);
});

test("resolveCheckout reports incomplete git directory when HEAD or objects is missing", (t) => {
  const path = makeTempDir("suco-incomplete-git-");
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const marker = join(path, ".git");
  const run = () => resolveCheckout({ environmentId: randomUUID(), kind: "local", path });

  mkdirSync(join(marker, "objects"), { recursive: true });
  assert.throws(run, /incomplete git directory/);

  writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main");
  assert.equal(run().kind, "git");

  rmSync(join(marker, "objects"), { recursive: true, force: true });
  assert.throws(run, /incomplete git directory/);
});

function runGit(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
}

test("R1-7: assertManagedCheckout checks workspace flags before reading gitdir and normalizes gitdir read errors", (t) => {
  const base = realpathSync.native(makeTempDir("suco-managed-check-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const wtId = "wt-r1-7";
  const wtPath = join(base, wtId);
  mkdirSync(repo, { recursive: true });
  runGit(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "hello");
  runGit(repo, "add", "a.txt");
  runGit(repo, "commit", "-qm", "init");
  runGit(repo, "worktree", "add", "-q", "-b", "suco/wt-r1-7", wtPath, "HEAD");

  const environmentId = randomUUID();
  const id = resolveCheckout({ environmentId, kind: "worktree", path: wtPath });
  assert.equal(id.kind, "git");
  const workspace: Workspace = {
    id: wtId,
    environmentId,
    projectId: "proj",
    kind: "worktree",
    path: wtPath,
    version: 1,
    managed: true,
    deliveryState: "active",
    sourceWorkspaceId: "src",
    branch: "suco/wt-r1-7",
    baseRef: "HEAD",
    checkoutId: id.checkoutId,
    createdAt: 1,
    updatedAt: 1,
  };
  assert.equal(assertManagedCheckout(workspace).checkoutId, id.checkoutId);

  const gitdirFile = join(id.gitDir.realpath, "gitdir");
  const originalGitdir = fs.readFileSync(gitdirFile, "utf8");

  // Missing gitdir must still throw unified error, and deliveryState === "removed" rejects before reading gitdir.
  rmSync(gitdirFile);
  assert.throws(
    () => assertManagedCheckout({ ...workspace, deliveryState: "removed" }),
    /^Error: managed checkout or branch changed$/,
  );
  assert.throws(() => assertManagedCheckout(workspace), /^Error: managed checkout or branch changed$/);

  // Corrupted/symlinked gitdir throws unified error (never raw ResourceIntegrityError).
  symlinkSync(join(wtPath, ".git"), gitdirFile);
  assert.throws(() => assertManagedCheckout(workspace), /^Error: managed checkout or branch changed$/);

  // Restored valid gitdir passes again.
  rmSync(gitdirFile);
  writeFileSync(gitdirFile, originalGitdir);
  assert.equal(assertManagedCheckout(workspace).checkoutId, id.checkoutId);
});
