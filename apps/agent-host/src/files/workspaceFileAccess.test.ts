import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FILE_PREVIEW_BYTES, RpcMethods } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { initialWorkspace } from "../workspaces/binding.ts";
import { WorkspaceFileAccess } from "./workspaceFileAccess.ts";

function setup(t: TestContext) {
  const parent = realpathSync(makeTempDir("suco-files-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "repo");
  mkdirSync(root);
  const w = initialWorkspace(randomUUID(), "w", "p", root, 0);
  return { root, parent, files: new WorkspaceFileAccess().bind(w) };
}
test("bounded strict UTF-8 and conditional refresh, including a frame of JSON control escapes", (t) => {
  const { root, files } = setup(t);
  const read = (data: Buffer | string, version?: string) => {
    writeFileSync(join(root, "a"), data);
    const response = files.read("a", version);
    assert.ok(RpcMethods["files.read"].result.safeParse(response).success);
    assert.ok(Buffer.byteLength(JSON.stringify(response)) < 8 * 1024 * 1024 - 1024);
    assert.ok("binary" in response);
    return response;
  };
  const empty = read("");
  assert.ok(!empty.binary && !empty.truncated && empty.text === "");
  assert.ok(read(Buffer.from([0xff]), empty.revision).binary);
  assert.ok(read(Buffer.from([0xe4, 0x88])).binary);
  assert.ok(read("a".repeat(8191) + "\0").binary);
  assert.ok(!read("a".repeat(8192) + "\0").binary);
  const exact = read(Buffer.alloc(FILE_PREVIEW_BYTES, 1));
  assert.ok(!exact.binary && !exact.truncated);
  for (const n of [1, 2, 3]) {
    const prefix = "x".repeat(FILE_PREVIEW_BYTES - n);
    const value = read(prefix + "🚀");
    assert.ok(!value.binary && value.truncated && value.text === prefix);
  }
});
test("one-level sorted pages, links are metadata only, no hardlinks, pipes, or traversals", (t) => {
  const { root, parent, files } = setup(t);
  mkdirSync(join(root, "z"));
  writeFileSync(join(root, "b"), "ok");
  writeFileSync(join(parent, "secret"), "private");
  symlinkSync(parent, join(root, "a"));
  const page = files.listDir("", 0, 2);
  assert.deepEqual(
    page.entries.map((e) => [e.path, e.directory, e.symlink]),
    [
      ["z", true, false],
      ["a", false, true],
    ],
  );
  assert.equal(page.cursor, 2);
  assert.equal(files.listDir("", 2).entries[0]!.name, "b");
  assert.equal(files.listDir("", 2).cursor, null);
  assert.deepEqual(files.listDir("z"), { entries: [], cursor: null });
  assert.throws(() => files.listDir("a"));
  assert.throws(() => files.stat("a/secret"));
  linkSync(join(parent, "secret"), join(root, "hard"));
  execFileSync("mkfifo", [join(root, "pipe")]);
  for (const path of [
    "a",
    "a/secret",
    "hard",
    "pipe",
    "z",
    "../secret",
    "/etc/passwd",
    "a//b",
    "a/./b",
    "a\\x",
    "C:/x",
    "a\0b",
  ]) {
    assert.throws(() => files.read(path), path);
  }
  for (const dir of ["/", "..", "x/..", "x//y"])
    assert.ok(!RpcMethods["files.listDir"].params.safeParse({ dir, threadId: "t" }).success);
});

test("unrelated sibling churn does not retry reads, while real move-and-restore rejects", (t) => {
  const base = realpathSync(makeTempDir("suco-files-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const parent = join(base, "parent");
  const root = join(parent, "repo");
  const sub = join(root, "sub");
  const decoyParent = join(base, "decoy-parent");
  const decoyRoot = join(decoyParent, "repo");
  const decoySub = join(decoyRoot, "sub");
  mkdirSync(sub, { recursive: true });
  mkdirSync(decoySub, { recursive: true });
  writeFileSync(join(root, "a"), "before");
  writeFileSync(join(sub, "nested"), "real-nested");
  writeFileSync(join(decoyRoot, "a"), "foreign");
  writeFileSync(join(decoySub, "nested"), "foreign-nested");

  const files = new WorkspaceFileAccess().bind(initialWorkspace(randomUUID(), "w", "p", root, 0));
  const decode = TextDecoder.prototype.decode;

  let decodeCalls = 0;
  const siblingHook = t.mock.method(TextDecoder.prototype, "decode", function (this: TextDecoder, bytes: Uint8Array) {
    decodeCalls++;
    mkdirSync(join(parent, `sibling-${decodeCalls}`));
    return decode.call(this, bytes);
  });
  const result = files.read("a");
  assert.ok("text" in result && result.text === "before");
  assert.equal(decodeCalls, 1);
  siblingHook.mock.restore();

  for (const [label, target, decoy, relPath] of [
    ["parent ancestor", parent, decoyParent, "a"],
    ["workspace root", root, decoyRoot, "a"],
    ["workspace subdir", sub, decoySub, "sub/nested"],
  ] as const) {
    let swapped = false;
    const hook = t.mock.method(TextDecoder.prototype, "decode", function (this: TextDecoder, bytes: Uint8Array) {
      if (!swapped) {
        swapped = true;
        renameSync(target, target + "-moved");
        symlinkSync(decoy, target);
        unlinkSync(target);
        renameSync(target + "-moved", target);
      }
      return decode.call(this, bytes);
    });
    assert.throws(() => files.read(relPath), /unsafe/, `expected rejection when ${label} moved and restored`);
    assert.equal(swapped, true);
    hook.mock.restore();
  }
});
