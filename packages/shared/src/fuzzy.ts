// Fuzzy matching for the composer's menus and the Host's file search: a case-insensitive
// subsequence match, scored so consecutive letters, word starts and short candidates rank first.

/** A word starts after one of these (path parts, kebab and snake case, dots, spaces, colons). */
const SEPARATORS = new Set(["/", "\\", "-", "_", ".", " ", ":"]);

/**
 * Strict relevance tiers for name and command completion (lower is better):
 * 0 exact match, 1 full prefix, 2 word-start contiguous substring, 3 mid-word contiguous substring, 4 subsequence.
 */
export const NAME_MATCH_RANK = {
  exact: 0,
  prefix: 1,
  wordPrefix: 2,
  substring: 3,
  subsequence: 4,
} as const;

export type NameMatchKind = keyof typeof NAME_MATCH_RANK;
export type NameMatchRank = (typeof NAME_MATCH_RANK)[NameMatchKind];

export interface NameMatch {
  kind: NameMatchKind;
  rank: NameMatchRank;
  /** Integer subsequence quality (`fuzzyBaseScore`) when `kind === "subsequence"`, 0 for higher tiers. */
  subsequenceScore: number;
  /** Length of the matched candidate text, used as a tiebreaker within the same tier. */
  length: number;
}

function fuzzyBaseScoreLower(t: string, q: string): number | null {
  if (q === "") return 0;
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
  return qi < q.length ? null : score;
}

/**
 * Integer subsequence match quality for `query` in `text`, or `null` when `query` is not a case-insensitive
 * subsequence of `text`. Higher is better; an empty query scores 0.
 */
export function fuzzyBaseScore(text: string, query: string): number | null {
  if (query === "") return 0;
  return fuzzyBaseScoreLower(text.toLowerCase(), query.toLowerCase());
}

/**
 * How well `query` matches `text`, or `null` when it does not (every query character must appear in order).
 * Higher is better. An empty query matches everything with 0.
 */
export function fuzzyScore(text: string, query: string): number | null {
  if (query === "") return 0;
  const t = text.toLowerCase();
  const score = fuzzyBaseScoreLower(t, query.toLowerCase());
  if (score === null) return null;
  // Of equal matches, the shorter text (less left over) first.
  return score - t.length / 1000;
}

/**
 * Structured five-tier name match (`exact` > `prefix` > `wordPrefix` > `substring` > `subsequence`), or `null`
 * when `query` does not match `text`. Checks later occurrences so a word-start match wins over an earlier mid-word
 * occurrence (e.g. `"at"` in `"cat:atlas"`).
 */
export function matchName(text: string, query: string): NameMatch | null {
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  if (t === q) return { kind: "exact", rank: NAME_MATCH_RANK.exact, subsequenceScore: 0, length: t.length };
  if (t.startsWith(q)) return { kind: "prefix", rank: NAME_MATCH_RANK.prefix, subsequenceScore: 0, length: t.length };
  const first = t.indexOf(q);
  if (first >= 0) {
    for (let i = first; i >= 0; i = t.indexOf(q, i + 1)) {
      if (i > 0 && SEPARATORS.has(t[i - 1]!)) {
        return { kind: "wordPrefix", rank: NAME_MATCH_RANK.wordPrefix, subsequenceScore: 0, length: t.length };
      }
    }
    return { kind: "substring", rank: NAME_MATCH_RANK.substring, subsequenceScore: 0, length: t.length };
  }
  const subsequenceScore = fuzzyBaseScoreLower(t, q);
  if (subsequenceScore === null) return null;
  return { kind: "subsequence", rank: NAME_MATCH_RANK.subsequence, subsequenceScore, length: t.length };
}

/** Orders better name matches first: tier, then subsequence quality (within tier 4 only), then shorter candidate. */
export function compareNameMatches(a: NameMatch, b: NameMatch): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.rank === NAME_MATCH_RANK.subsequence && a.subsequenceScore !== b.subsequenceScore) {
    return b.subsequenceScore - a.subsequenceScore;
  }
  return a.length - b.length;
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
