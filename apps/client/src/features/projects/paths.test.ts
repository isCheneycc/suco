import assert from "node:assert/strict";
import { test } from "node:test";
import { folderName, isFolderUrl, pastedPath, pathOfFileUrl } from "./paths.ts";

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
