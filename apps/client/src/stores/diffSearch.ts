import type { PatchLines } from "./changes.ts";

/** A rewritten rename can be a deletion and an addition, in either order. A normal rename has one native path. */
export function diffSidePaths(files: readonly { path: string; status: string }[]) {
  const first = files[0];
  if (!first) return null;
  return {
    old: files.find((file) => file.status === "deleted")?.path ?? first.path,
    new: files.find((file) => file.status === "added")?.path ?? first.path,
  };
}

/** Zero-based file lines and UTF-16 columns, as DiffView's revealLine and decorations expect. */
export interface DiffMatch {
  side: "old" | "new";
  line: number;
  start: number;
  end: number;
}

export function findDiffMatches(lines: PatchLines, query: string): DiffMatch[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const matches: DiffMatch[] = [];
  for (const { side, number, text } of lines.rows) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      matches.push({ side, line: number - 1, start: match.index, end: match.index + match[0].length });
    }
  }
  return matches;
}
