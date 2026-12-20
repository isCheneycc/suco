import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ResourceIntegrityError } from "./files.ts";
import { assertDisjointManagedRoots, draftThreadKey, SessionDrafts } from "./sessionDrafts.ts";
import { makeTempDir } from "../temp.ts";

describe("SessionDrafts", () => {
  test("dirFor is pure and hashes client threadIds; ensureDir creates lazily inside env dir", (t) => {
    const root = makeTempDir("suco-drafts-unit-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const draftsRoot = join(root, "drafts");
    const envId = "11111111-1111-4111-8111-111111111111";
    const drafts = new SessionDrafts(draftsRoot, envId);

    const trickyId = "../../escape/thread";
    const expectedPath = join(draftsRoot, envId, draftThreadKey(trickyId));
    assert.equal(drafts.dirFor(trickyId), expectedPath);
    assert.equal(existsSync(draftsRoot), false, "dirFor must not touch disk");

    const created = drafts.ensureDir(trickyId);
    assert.equal(existsSync(created), true);
    assert.ok(created.endsWith(`/${envId}/${draftThreadKey(trickyId)}`));
  });

  test("assertDisjointManagedRoots rejects equal, nested, symlink-aliased, and macOS case-variant overlaps", (t) => {
    const root = makeTempDir("suco-drafts-disjoint-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const resources = join(root, "resources");
    const drafts = join(root, "drafts");
    mkdirSync(resources, { recursive: true });

    // Disjoint roots pass (even when drafts doesn't exist yet).
    assert.doesNotThrow(() => assertDisjointManagedRoots(resources, drafts));

    // Equal or nested either way fails.
    assert.throws(() => assertDisjointManagedRoots(resources, resources), ResourceIntegrityError);
    assert.throws(() => assertDisjointManagedRoots(resources, join(resources, "blobs")), ResourceIntegrityError);
    assert.throws(() => assertDisjointManagedRoots(join(drafts, "sub"), drafts), ResourceIntegrityError);

    // Symlinked parent alias fails.
    const alias = join(root, "alias");
    symlinkSync(resources, alias);
    assert.throws(() => assertDisjointManagedRoots(resources, join(alias, "blobs")), ResourceIntegrityError);

    // macOS case-variant and /var <-> /private/var overlap fails on darwin.
    assert.throws(
      () => assertDisjointManagedRoots(resources, join(root, "RESOURCES", "blobs"), "darwin"),
      ResourceIntegrityError,
    );
    assert.throws(
      () => assertDisjointManagedRoots("/var/tmp/suco-res", "/private/var/tmp/suco-res/blobs", "darwin"),
      ResourceIntegrityError,
    );
  });

  test("resolvePath enforces per-thread boundaries and rejects symlinks, hardlinks, .git, and sensitive segments", (t) => {
    const root = makeTempDir("suco-drafts-resolve-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const draftsRoot = join(root, "drafts");
    const drafts = new SessionDrafts(draftsRoot, "22222222-2222-4222-8222-222222222222");

    const dirA = drafts.ensureDir("thread-a");
    const dirB = drafts.ensureDir("thread-b");
    const fileA = join(dirA, "preview.html");
    const nestedA = join(dirA, "sub", "app.js");
    const fileB = join(dirB, "secret.html");
    mkdirSync(join(dirA, "sub"), { recursive: true });
    writeFileSync(fileA, "<h1>A</h1>");
    writeFileSync(nestedA, "console.log(1)");
    writeFileSync(fileB, "<h1>B</h1>");

    const resolvedAbs = drafts.resolvePath("thread-a", fileA);
    assert.equal(resolvedAbs?.kind, "file");
    assert.equal(resolvedAbs?.relativePath, "preview.html");
    assert.equal(typeof resolvedAbs?.threadDir.dev, "bigint");
    assert.equal(typeof resolvedAbs?.threadDir.ino, "bigint");

    const resolvedRel = drafts.resolvePath("thread-a", "sub/app.js");
    assert.equal(resolvedRel?.kind, "file");
    assert.equal(resolvedRel?.relativePath, "sub/app.js");

    assert.equal(drafts.resolvePath("thread-a", ".", { allowRoot: false }), null);
    const rootHit = drafts.resolvePath("thread-a", ".", { allowRoot: true });
    assert.equal(rootHit?.kind, "dir");
    assert.equal(rootHit?.relativePath, "");

    // Cross-thread path returns null.
    assert.equal(drafts.resolvePath("thread-a", fileB), null);
    assert.equal(drafts.resolvePath("thread-a", "../" + draftThreadKey("thread-b") + "/secret.html"), null);

    // Symlinked file inside draft dir is rejected.
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "nope");
    const symlinkFile = join(dirA, "link.txt");
    symlinkSync(outside, symlinkFile);
    assert.throws(() => drafts.resolvePath("thread-a", symlinkFile), ResourceIntegrityError);

    // Hardlinked file inside draft dir is rejected.
    const hardlinkFile = join(dirA, "hard.txt");
    linkSync(outside, hardlinkFile);
    assert.throws(() => drafts.resolvePath("thread-a", hardlinkFile), ResourceIntegrityError);

    // .git and sensitive segments (.ssh) are rejected.
    mkdirSync(join(dirA, ".git"), { recursive: true });
    writeFileSync(join(dirA, ".git", "HEAD"), "ref: refs/heads/main");
    assert.throws(() => drafts.resolvePath("thread-a", ".git/HEAD"), ResourceIntegrityError);

    mkdirSync(join(dirA, ".ssh"), { recursive: true });
    writeFileSync(join(dirA, ".ssh", "id_ed25519"), "key");
    assert.throws(() => drafts.resolvePath("thread-a", ".ssh/id_ed25519"), ResourceIntegrityError);
  });

  test("resolvePath works when draftsRoot lives under a symlinked parent directory", (t) => {
    const root = makeTempDir("suco-drafts-symlink-parent-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const realParent = join(root, "real");
    const aliasParent = join(root, "alias");
    mkdirSync(realParent, { recursive: true });
    symlinkSync(realParent, aliasParent);

    const drafts = new SessionDrafts(join(aliasParent, "drafts"), "33333333-3333-4333-8333-333333333333");
    drafts.ensureDir("t1");
    const logicalPath = join(drafts.dirFor("t1"), "demo.html");
    writeFileSync(logicalPath, "<p>ok</p>");

    assert.equal(drafts.containsPath(logicalPath), true);
    const hit = drafts.resolvePath("t1", logicalPath);
    assert.equal(hit?.kind, "file");
    assert.equal(hit?.relativePath, "demo.html");
  });

  test("extractDraftTree creates unique non-overwriting folders, rolls back partial failures, and resists parent swaps", (t) => {
    const root = makeTempDir("suco-drafts-extract-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const drafts = new SessionDrafts(join(root, "drafts"), "44444444-4444-4444-8444-444444444444");

    // First extraction + unpublished local edits.
    const firstDir = drafts.extractDraftTree("t1", "artifact-11111111-rev1", [
      { path: "index.html", bytes: Buffer.from("<h1>v1</h1>") },
      { path: "assets/style.css", bytes: Buffer.from("body{color:red}") },
    ]);
    writeFileSync(join(firstDir, "index.html"), "<h1>unpublished local edit</h1>");
    writeFileSync(join(firstDir, "assets/extra.txt"), "keep me");

    // Second extraction allocates a separate folder and preserves firstDir's unpublished edits.
    const secondDir = drafts.extractDraftTree("t1", "artifact-11111111-rev1", [
      { path: "index.html", bytes: Buffer.from("<h1>v1</h1>") },
    ]);
    assert.notEqual(secondDir, firstDir);
    assert.equal(readFileSync(join(firstDir, "index.html"), "utf8"), "<h1>unpublished local edit</h1>");
    assert.equal(readFileSync(join(firstDir, "assets/extra.txt"), "utf8"), "keep me");
    assert.equal(readFileSync(join(secondDir, "index.html"), "utf8"), "<h1>v1</h1>");

    // Failed extraction midway rolls back ONLY its own new dir and leaves firstDir intact.
    let failedDir = "";
    assert.throws(
      () =>
        drafts.extractDraftTree(
          "t1",
          "artifact-11111111-rev1",
          [
            { path: "ok.html", bytes: Buffer.from("ok") },
            { path: ".git/config", bytes: Buffer.from("forbidden") },
          ],
          {
            beforeWriteEntry: (_entry, targetDir) => {
              failedDir = targetDir;
            },
          },
        ),
      ResourceIntegrityError,
    );
    assert.ok(failedDir);
    assert.equal(existsSync(failedDir), false, "failed extraction dir is rolled back");
    assert.equal(readFileSync(join(firstDir, "index.html"), "utf8"), "<h1>unpublished local edit</h1>");

    // Deterministic parent-dir symlink swap mid-extraction: fails closed without writing/deleting external sentinel.
    const outsideDir = join(root, "outside-sentinel");
    mkdirSync(outsideDir, { recursive: true });
    const sentinel = join(outsideDir, "sentinel.txt");
    writeFileSync(sentinel, "untouched");
    assert.throws(
      () =>
        drafts.extractDraftTree(
          "t1",
          "artifact-11111111-rev2",
          [
            { path: "assets/a.js", bytes: Buffer.from("a") },
            { path: "assets/b.js", bytes: Buffer.from("b") },
          ],
          {
            beforeWriteEntry: (entryPath, targetDir) => {
              if (entryPath === "assets/b.js") {
                rmSync(join(targetDir, "assets"), { recursive: true, force: true });
                symlinkSync(outsideDir, join(targetDir, "assets"));
              }
            },
          },
        ),
      ResourceIntegrityError,
    );
    assert.equal(readFileSync(sentinel, "utf8"), "untouched");
    assert.equal(existsSync(join(outsideDir, "b.js")), false);
  });

  test("removeThread, sweepOrphans, and clearNonLive preserve unknown entries and newly created live threads", (t) => {
    const root = makeTempDir("suco-drafts-lifecycle-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const draftsRoot = join(root, "drafts");
    const envId = "55555555-5555-4555-8555-555555555555";
    const drafts = new SessionDrafts(draftsRoot, envId);

    drafts.ensureDir("t1");
    drafts.ensureDir("t2");
    drafts.ensureDir("t3");
    const envDir = join(draftsRoot, envId);
    writeFileSync(join(envDir, ".DS_Store"), "mac");
    // Unknown file (e.g. a 64-hex blob digest), unknown directory name, and symlink must NEVER be deleted.
    const fakeBlob = "a".repeat(64);
    writeFileSync(join(envDir, fakeBlob), "blob-data");
    mkdirSync(join(envDir, "custom-notes"), { recursive: true });
    const extTarget = join(root, "ext");
    mkdirSync(extTarget, { recursive: true });
    symlinkSync(extTarget, join(envDir, "0123456789abcdef0123456789abcdef"));

    assert.equal(drafts.removeThread("t2"), true);
    assert.equal(existsSync(drafts.dirFor("t2")), false);
    assert.equal(existsSync(drafts.dirFor("t1")), true);

    const swept = drafts.sweepOrphans(["t1"]);
    assert.deepEqual(swept.removed, [draftThreadKey("t3")]);
    assert.deepEqual(swept.preservedUnknown, ["0123456789abcdef0123456789abcdef", fakeBlob, "custom-notes"]);
    assert.equal(existsSync(join(envDir, fakeBlob)), true);
    assert.equal(existsSync(join(envDir, "custom-notes")), true);
    assert.equal(existsSync(extTarget), true);

    // clearNonLive keeps newly live threads (and preserved unknown entries), removing only dead draft keys.
    drafts.ensureDir("new-live");
    const clearedWithLive = drafts.clearNonLive(["new-live"]);
    assert.deepEqual(clearedWithLive.removed, [draftThreadKey("t1")]);
    assert.equal(existsSync(drafts.dirFor("new-live")), true);
    assert.equal(existsSync(drafts.dirFor("t1")), false);

    // Once unknown entries and live threads are gone, clearNonLive removes the empty env dir cleanly.
    rmSync(join(envDir, fakeBlob), { force: true });
    rmSync(join(envDir, "custom-notes"), { recursive: true, force: true });
    rmSync(join(envDir, "0123456789abcdef0123456789abcdef"), { force: true });
    rmSync(join(envDir, ".DS_Store"), { force: true });
    drafts.clearNonLive([]);
    assert.equal(existsSync(envDir), false);
  });
});
