import assert from "node:assert/strict";
import { test } from "node:test";
import { deferredError } from "./errors.ts";
import {
  appendPage,
  doublePress,
  initialTree,
  revealFile,
  revealPage,
  toggleDirectory,
  treeRows,
  type Page,
} from "./fileTree.ts";
import { withFallbackLocale } from "./i18n.ts";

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
test("pointer double press survives row remount but never crosses resources, distance or deadline", () => {
  const first = { key: "w:a", pagePosition: { x: 8, y: 9 }, time: 0 };
  assert.ok(doublePress(first, { ...first, time: 350, pagePosition: { x: 11, y: 13 } }));
  for (const change of [{ time: 351 }, { time: -1 }, { key: "w2:a" }, { pagePosition: { x: 15, y: 9 } }])
    assert.ok(!doublePress(first, { ...first, ...change }));
});

test("directory error rows defer translation so switching locale updates messages immediately while preserving diagnostics", () => {
  const structuredErr = { code: "forbidden", message: "EACCES /private" };
  const pages = new Map<string, Page>([["", { entries: [], cursor: null, error: structuredErr }]]);
  const zhRow = withFallbackLocale("zh-CN", () => treeRows(initialTree(), pages)[0]);
  const enRow = withFallbackLocale("en", () => treeRows(initialTree(), pages)[0]);
  assert.equal(zhRow?.kind, "error");
  assert.equal(enRow?.kind, "error");
  if (zhRow?.kind === "error" && enRow?.kind === "error") {
    assert.equal(zhRow.label, "无权限执行此操作 (EACCES /private)");
    assert.equal(enRow.label, "Permission denied (EACCES /private)");
  }

  const deferredPages = new Map<string, Page>([
    ["", { entries: [], cursor: null, error: deferredError("resources.reasons.resource_revoked") }],
  ]);
  const zhDef = withFallbackLocale("zh-CN", () => treeRows(initialTree(), deferredPages)[0]);
  const enDef = withFallbackLocale("en", () => treeRows(initialTree(), deferredPages)[0]);
  if (zhDef?.kind === "error" && enDef?.kind === "error") {
    assert.equal(zhDef.label, "没有权限访问该文件");
    assert.equal(enDef.label, "No permission to access this file");
  }
});
