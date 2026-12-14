// Fuzzy matching for the composer's menus and the Host's file search: a case-insensitive
// subsequence match, scored so consecutive letters, word starts and short candidates rank first.

/** A word starts after one of these (path parts, kebab and snake case, dots). */
const SEPARATORS = new Set(["/", "\\", "-", "_", ".", " ", ":"]);

/**
 * How well `query` matches `text`, or `null` when it does not (every query character must appear in order).
 * Higher is better. An empty query matches everything with 0.
 */
export function fuzzyScore(text: string, query: string): number | null {
  if (query === "") return 0;
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  let score = 0;
  let last = -2;
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    score += ti === last + 1 ? 3 : 1;
    if (ti === 0 || SEPARATORS.has(t[ti - 1]!)) score += 2;
    last = ti;
    qi++;
  }
  if (qi < q.length) return null;
  // Of equal matches, the shorter text (less left over) first.
  return score - t.length / 1000;
}

/** The best `limit` matches of `query` among `items`, best first; ties keep the items' order. */
export function fuzzyFilter<T>(items: readonly T[], query: string, textOf: (item: T) => string, limit: number): T[] {
  if (query === "") return items.slice(0, limit);
  const scored: { item: T; score: number; index: number }[] = [];
  items.forEach((item, index) => {
    const score = fuzzyScore(textOf(item), query);
    if (score !== null) scored.push({ item, score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit).map((s) => s.item);
}
