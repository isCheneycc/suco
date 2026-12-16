import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("discard a read during ancestor churn and revalidate the file before retrying", (t) => {
  const { root, parent, files } = setup(t);
  const path = join(root, "a");
  writeFileSync(path, "before");
  const decode = TextDecoder.prototype.decode;
  let changed = false;
  t.mock.method(TextDecoder.prototype, "decode", function (this: TextDecoder, bytes: Uint8Array) {
    if (!changed) {
      changed = true;
      mkdirSync(join(parent, "sibling"));
    }
    return decode.call(this, bytes);
  });
  const result = files.read("a");
  assert.ok(changed && "text" in result && result.text === "before");
});
