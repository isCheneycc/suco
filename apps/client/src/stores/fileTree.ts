import type { FileEntry, RpcResult } from "@suco/protocol/client";
import { describeError } from "./errors.ts";
import { tr } from "./i18n.ts";

export interface TreeView {
  expanded: ReadonlySet<string>;
  filter: string;
}
export const initialTree = (): TreeView => ({ expanded: new Set(), filter: "" });
export interface Page {
  entries: readonly FileEntry[];
  cursor: number | null;
  pending?: boolean;
  error?: unknown;
}
export type Pages = ReadonlyMap<string, Page>;
export function toggleDirectory(view: TreeView, dir: string) {
  const expanded = new Set(view.expanded);
  if (!expanded.delete(dir)) expanded.add(dir);
  return { ...view, expanded };
}
export function revealFile(view: TreeView, path: string) {
  const expanded = new Set(view.expanded);
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) expanded.add(path.slice(0, i));
  return { ...view, expanded };
}
export function appendPage(previous: Page | undefined, page: RpcResult<"files.listDir">): Page {
  const entries = new Map(previous?.entries.map((e) => [e.path, e]));
  for (const entry of page.entries) entries.set(entry.path, entry);
  return { entries: [...entries.values()], cursor: page.cursor };
}
export type TreeRow = {
  path: string;
  depth: number;
  kind: "file" | "directory" | "more" | "pending" | "error" | "empty";
  label: string;
  symlink?: boolean;
};
export function treeRows(view: TreeView, pages: Pages, matches: readonly string[] = []): TreeRow[] {
  if (view.filter.trim()) return matches.map((path) => ({ path, depth: 0, kind: "file", label: path }));
  const rows: TreeRow[] = [];
  function visit(dir: string, depth: number) {
    const page = pages.get(dir);
    for (const entry of page?.entries ?? []) {
      rows.push({
        path: entry.path,
        label: entry.name,
        kind: entry.directory ? "directory" : "file",
        depth,
        symlink: entry.symlink,
      });
      if (entry.directory && view.expanded.has(entry.path)) visit(entry.path, depth + 1);
    }
    const row = { path: dir, depth };
    if (!page || page.pending) rows.push({ ...row, kind: "pending", label: tr("fileTree.loading") });
    else if (page.error !== undefined && page.error !== null && page.error !== "")
      rows.push({ ...row, kind: "error", label: describeError(page.error) });
    else if (page.cursor !== null) rows.push({ ...row, kind: "more", label: tr("fileTree.loadMore") });
    else if (!page.entries.length) rows.push({ ...row, kind: "empty", label: tr("fileTree.emptyDir") });
  }
  visit("", 0);
  return rows;
}
/** Load only the next missing page on the selected path, including later pages in ancestors. */
export function revealPage(path: string, pages: Pages, view: TreeView) {
  let dir = "";
  for (const name of path.split("/")) {
    const page = pages.get(dir);
    if (page?.error || page?.pending) return null;
    const next = dir ? dir + "/" + name : name;
    if (!page?.entries.some((entry) => entry.path === next)) return page?.cursor === null ? null : dir;
    if (!view.expanded.has(next)) return null;
    dir = next;
  }
  return null;
}
export interface FilePress {
  key: string;
  pagePosition: { x: number; y: number };
  time: number;
}
export function doublePress(first: FilePress | null, next: FilePress) {
  return (
    !!first &&
    first.key === next.key &&
    next.time >= first.time &&
    next.time - first.time <= 350 &&
    Math.hypot(first.pagePosition.x - next.pagePosition.x, first.pagePosition.y - next.pagePosition.y) <= 5
  );
}
