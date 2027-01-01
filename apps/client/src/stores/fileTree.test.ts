import assert from "node:assert/strict";
import { test } from "node:test";
import { appendPage, initialTree, revealFile, revealPage, toggleDirectory, treeRows, type Page } from "./fileTree.ts";

const entry = (path: string, directory = false) => ({
  name: path.split("/").at(-1)!,
  path,
  directory,
  symlink: false,
  size: 0,
});
test("locate across pages, expand ancestors, preserve unrelated branches, flatten search independently", () => {
  const path = "a/b/c";
  const view = revealFile(toggleDirectory(initialTree(), "z"), path);
  const pages = new Map<string, Page>();
  assert.equal(revealPage(path, pages, view), "");
  pages.set("", { entries: [entry("z", true)], cursor: 1 });
  assert.equal(revealPage(path, pages, view), "");
  pages.set("", appendPage(pages.get(""), { entries: [entry("z", true), entry("a", true)], cursor: null }));
  assert.equal(revealPage(path, pages, view), "a");
  pages.set("a", { entries: [entry("a/b", true)], cursor: 1 });
  pages.set("a/b", { entries: [entry(path)], cursor: null });
  assert.equal(revealPage(path, pages, view), null);
  const rows = treeRows(view, pages);
  assert.deepEqual(
    rows.map((r) => [r.kind, r.depth]),
    [
      ["directory", 0],
      ["pending", 1],
      ["directory", 0],
      ["directory", 1],
      ["file", 2],
      ["more", 1],
    ],
  );
  assert.equal(treeRows({ ...view, filter: "c" }, pages, [path])[0]?.label, path);
  const closed = toggleDirectory(view, "a");
  assert.equal(treeRows(closed, pages).length, 3);
  assert.deepEqual(treeRows(toggleDirectory(closed, "a"), pages), rows);
});
test("errors and end of paging stop auto-reveal, empty and pending stay distinct", () => {
  for (const page of [
    { entries: [], cursor: 2, error: "denied" },
    { entries: [], cursor: 2, pending: true },
    { entries: [], cursor: null },
  ]) {
    const pages = new Map([["", page]]);
    assert.equal(revealPage("a", pages, initialTree()), null);
    assert.equal(
      treeRows(initialTree(), pages)[0]?.kind,
      "error" in page ? "error" : "pending" in page ? "pending" : "empty",
    );
  }
});
