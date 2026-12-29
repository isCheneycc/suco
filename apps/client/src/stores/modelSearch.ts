// Shared model search and ranking kernel for both `@` composer mentions and ⌘K command palette.
// Pure (no NSH imports) so node:test covers it. Keeps model-name matches strictly ahead of provider-name matches,
// suppresses partial provider noise when strong model matches exist, and preserves provider catalog order on
// provider-only queries.
import type { ProviderId } from "@suco/protocol/client";
import { matchName, NAME_MATCH_RANK, type NameMatch } from "@suco/shared";
import type { FavoriteModel } from "./favoriteModels.ts";

const WORD_SEPARATORS = new Set(["/", "\\", "-", "_", ".", " ", ":"]);

/**
 * Strict field + relevance tiers for model search (lower is better):
 * model-name exact > id exact > model-name prefix > model-name wordPrefix > bounded cross-field >
 * model-name substring > id contiguous > model-name subsequence > cross-field subsequence >
 * full provider name > partial provider name.
 */
const MODEL_MATCH_TIER = {
  labelExact: 0,
  idExact: 1,
  labelPrefix: 2,
  labelWordPrefix: 3,
  crossField: 4,
  labelSubstring: 5,
  idContiguous: 6,
  labelSubsequence: 7,
  crossFieldSubsequence: 8,
  providerFull: 9,
  providerPartial: 10,
} as const;

type ModelMatchTier = (typeof MODEL_MATCH_TIER)[keyof typeof MODEL_MATCH_TIER];

export interface SearchableModel<T> {
  item: T;
  provider: ProviderId;
  /** Provider's user-facing display name (e.g. `"Grok Build"`, `"Codex"`, `"Antigravity"`). */
  providerName: string;
  /** Model's display name (e.g. `"Grok 4.7"`, `"Claude Opus 5.6"`). */
  label: string;
  /** Optional model id (searched only when `matchId` is enabled, e.g. ⌘K). */
  id?: string;
  /** Deduplication and favorite lookup key (`model:<provider>:<id>`). */
  key: string;
}

export interface SearchModelsOptions {
  /** User-starred models prioritized within the same match tier and at the top of provider-only results. */
  favorites?: readonly FavoriteModel[];
  /** Maximum results to return; non-positive values return `[]`. */
  limit: number;
  /** Whether to match against `item.id` (exact and contiguous matches only, no scattered subsequences). */
  matchId?: boolean;
  /** Max items per provider when supplementing with a partial provider-name match (default 3). */
  partialProviderLimit?: number;
}

export interface SearchModelsResult<T> {
  items: T[];
  /** True only when more eligible results matched than `limit` allowed (excludes suppressed/preview-capped items). */
  truncated: boolean;
}

interface CandidateRank {
  tier: ModelMatchTier;
  subRank: number;
  subsequenceScore: number;
  /** Whether shorter lowercased model label breaks ties among non-favorites in this tier. */
  useLengthTiebreak: boolean;
  length: number;
}

function normalizeQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeProvider(providerName: string): { norm: string; compact: string; firstWord: string } {
  const norm = providerName.trim().toLowerCase().replace(/\s+/g, " ");
  const compact = norm.replace(/ /g, "");
  const firstWord = norm.split(/[\s\-_.:/]+/)[0] ?? "";
  return { norm, compact, firstWord };
}

/**
 * Space-collapsed match on `t` (lowercased model label) that preserves original word-start boundaries so
 * space-free `@` queries like `grok4.7` (`exact`) and `opus5.6` (`wordPrefix` on `"Claude Opus 5.6"`) retain
 * strong tiers without collapsing separators like `.` or `-`.
 */
function compactLabelMatch(t: string, q: string): NameMatch | null {
  let compact = "";
  const wordStarts: boolean[] = [];
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (/\s/.test(ch)) continue;
    wordStarts.push(i === 0 || WORD_SEPARATORS.has(t[i - 1]!));
    compact += ch;
  }
  if (compact === q) {
    return { kind: "exact", rank: NAME_MATCH_RANK.exact, subsequenceScore: 0, length: t.length };
  }
  if (compact.startsWith(q)) {
    return { kind: "prefix", rank: NAME_MATCH_RANK.prefix, subsequenceScore: 0, length: t.length };
  }
  const first = compact.indexOf(q);
  if (first < 0) return null;
  for (let i = first; i >= 0; i = compact.indexOf(q, i + 1)) {
    if (wordStarts[i]) {
      return { kind: "wordPrefix", rank: NAME_MATCH_RANK.wordPrefix, subsequenceScore: 0, length: t.length };
    }
  }
  return { kind: "substring", rank: NAME_MATCH_RANK.substring, subsequenceScore: 0, length: t.length };
}

function matchModelLabel(label: string, qNorm: string): NameMatch | null {
  const t = label.toLowerCase().replace(/\s+/g, " ");
  const raw = matchName(t, qNorm);
  if (raw?.rank === NAME_MATCH_RANK.exact) return raw;
  if (!/\s/.test(qNorm) && t.includes(" ")) {
    const compact = compactLabelMatch(t, qNorm);
    if (compact && (!raw || compact.rank < raw.rank)) return compact;
  }
  return raw;
}

function labelMatchToCandidate(match: NameMatch): CandidateRank {
  switch (match.kind) {
    case "exact":
      return {
        tier: MODEL_MATCH_TIER.labelExact,
        subRank: 0,
        subsequenceScore: 0,
        useLengthTiebreak: true,
        length: match.length,
      };
    case "prefix":
      return {
        tier: MODEL_MATCH_TIER.labelPrefix,
        subRank: 0,
        subsequenceScore: 0,
        useLengthTiebreak: true,
        length: match.length,
      };
    case "wordPrefix":
      return {
        tier: MODEL_MATCH_TIER.labelWordPrefix,
        subRank: 0,
        subsequenceScore: 0,
        useLengthTiebreak: true,
        length: match.length,
      };
    case "substring":
      return {
        tier: MODEL_MATCH_TIER.labelSubstring,
        subRank: 0,
        subsequenceScore: 0,
        useLengthTiebreak: true,
        length: match.length,
      };
    case "subsequence":
      return {
        tier: MODEL_MATCH_TIER.labelSubsequence,
        subRank: 0,
        subsequenceScore: match.subsequenceScore,
        useLengthTiebreak: true,
        length: match.length,
      };
  }
}

function matchModelId(id: string, qNorm: string): CandidateRank | null {
  const m = matchName(id, qNorm);
  if (!m || m.kind === "subsequence") return null;
  if (m.kind === "exact") {
    return {
      tier: MODEL_MATCH_TIER.idExact,
      subRank: 0,
      subsequenceScore: 0,
      useLengthTiebreak: true,
      length: m.length,
    };
  }
  return {
    tier: MODEL_MATCH_TIER.idContiguous,
    subRank: m.rank,
    subsequenceScore: 0,
    useLengthTiebreak: true,
    length: m.length,
  };
}

function matchProviderName(provider: { norm: string; compact: string }, qNorm: string): "full" | "partial" | null {
  if (!provider.norm) return null;
  const noSpaces = !/\s/.test(qNorm);
  const qCompact = noSpaces ? qNorm : qNorm.replace(/ /g, "");
  if (qNorm === provider.norm || qCompact === provider.compact) return "full";
  const m = matchName(provider.norm, qNorm);
  if (m && (m.kind === "prefix" || m.kind === "wordPrefix")) return "partial";
  if (noSpaces && provider.compact.startsWith(qNorm)) return "partial";
  return null;
}

/**
 * Bounded cross-field (`provider + model`) match:
 * - Skipped whenever `qNorm` is still a prefix/match of the provider name itself (e.g. `grokb`).
 * - Allows full provider name (with or without spaces) + any model remainder, including numeric versions (`codex6.3`, `grokbuild5.5`).
 * - Allows partial first-word provider prefix (e.g. `grok` of `Grok Build`) + non-numeric model remainder (`grokopus`, `grok claude`),
 *   blocking numeric remainders (`grok4.7`) so version queries stay on the matching model family instead of pulling in unrelated models.
 */
function matchCrossField(
  provider: { norm: string; compact: string; firstWord: string },
  label: string,
  qNorm: string,
  providerMatch: "full" | "partial" | null,
): CandidateRank | null {
  if (!provider.norm || providerMatch !== null) return null;
  const prefixes: { prefix: string; full: boolean }[] = [{ prefix: provider.norm, full: true }];
  if (provider.compact !== provider.norm) prefixes.push({ prefix: provider.compact, full: true });
  if (provider.firstWord && provider.firstWord !== provider.norm && provider.firstWord !== provider.compact) {
    prefixes.push({ prefix: provider.firstWord, full: false });
  }

  let best: CandidateRank | null = null;
  for (const { prefix, full } of prefixes) {
    if (!qNorm.startsWith(prefix) || qNorm.length <= prefix.length) continue;
    const rawRest = qNorm.slice(prefix.length);
    // Keep file paths / extensions like `@grok/adapter.ts`, `@grok.ts`, or `grok-.7` from triggering cross-field hits.
    if (rawRest.startsWith("/") || rawRest.startsWith(".")) continue;
    const modelQuery = rawRest.replace(/^[\s\-_:]+/, "");
    if (!modelQuery || modelQuery.startsWith("/") || modelQuery.startsWith(".")) continue;
    if (!full && /^\d/.test(modelQuery)) continue;
    const match = matchModelLabel(label, modelQuery);
    if (!match) continue;
    const candidate: CandidateRank =
      match.kind === "subsequence"
        ? {
            tier: MODEL_MATCH_TIER.crossFieldSubsequence,
            subRank: 0,
            subsequenceScore: match.subsequenceScore,
            useLengthTiebreak: true,
            length: match.length,
          }
        : {
            tier: MODEL_MATCH_TIER.crossField,
            subRank: match.rank,
            subsequenceScore: 0,
            useLengthTiebreak: true,
            length: match.length,
          };
    if (!best || compareCandidateRank(candidate, best) < 0) best = candidate;
  }
  return best;
}

function compareCandidateRank(a: CandidateRank, b: CandidateRank): number {
  return a.tier - b.tier || a.subRank - b.subRank || b.subsequenceScore - a.subsequenceScore;
}

function bestMatchFor<T>(candidate: SearchableModel<T>, qNorm: string, matchId: boolean): CandidateRank | null {
  const provider = normalizeProvider(candidate.providerName);
  const providerMatch = matchProviderName(provider, qNorm);
  let best: CandidateRank | null = null;
  const consider = (next: CandidateRank | null) => {
    if (next && (!best || compareCandidateRank(next, best) < 0)) best = next;
  };

  const labelMatch = matchModelLabel(candidate.label, qNorm);
  if (labelMatch) consider(labelMatchToCandidate(labelMatch));
  if (matchId && candidate.id) consider(matchModelId(candidate.id, qNorm));
  consider(matchCrossField(provider, candidate.label, qNorm, providerMatch));
  if (providerMatch !== null) {
    consider({
      tier: providerMatch === "full" ? MODEL_MATCH_TIER.providerFull : MODEL_MATCH_TIER.providerPartial,
      subRank: 0,
      subsequenceScore: 0,
      useLengthTiebreak: false,
      length: 0,
    });
  }
  return best;
}

/**
 * Searches and ranks `models` for non-empty `query` with strict field precedence (model name > bounded cross-field >
 * provider name), favorite tiebreaking within equal relevance, partial-provider suppression when strong model matches
 * exist, and exact `truncated` reporting.
 */
export function searchModels<T>(
  models: readonly SearchableModel<T>[],
  query: string,
  options: SearchModelsOptions,
): SearchModelsResult<T> {
  const qNorm = normalizeQuery(query);
  const cap = options.limit > 0 ? Math.floor(options.limit) : 0;
  if (!qNorm) return { items: [], truncated: false };

  const favOrder = new Map<string, number>();
  for (const fav of options.favorites ?? []) {
    const key = `model:${fav.provider}:${fav.model}`;
    if (!favOrder.has(key)) favOrder.set(key, favOrder.size);
  }

  interface Scored {
    model: SearchableModel<T>;
    rank: CandidateRank;
    favorite: boolean;
    favoriteIndex: number;
    index: number;
  }

  const seen = new Set<string>();
  const matched: Scored[] = [];
  let hasStrongMatch = false;
  models.forEach((model, index) => {
    if (seen.has(model.key)) return;
    seen.add(model.key);
    const rank = bestMatchFor(model, qNorm, Boolean(options.matchId));
    if (!rank) return;
    if (rank.tier <= MODEL_MATCH_TIER.crossField) hasStrongMatch = true;
    const favIdx = favOrder.get(model.key);
    matched.push({
      model,
      rank,
      favorite: favIdx !== undefined,
      favoriteIndex: favIdx ?? Number.POSITIVE_INFINITY,
      index,
    });
  });

  const compareScored = (a: Scored, b: Scored): number =>
    compareCandidateRank(a.rank, b.rank) ||
    Number(b.favorite) - Number(a.favorite) ||
    (a.favorite
      ? a.favoriteIndex - b.favoriteIndex
      : a.rank.useLengthTiebreak
        ? a.rank.length - b.rank.length || a.index - b.index
        : a.index - b.index);

  matched.sort(compareScored);

  const partialLimit = Math.max(0, Math.floor(options.partialProviderLimit ?? 3));
  const partialCounts = new Map<ProviderId, number>();
  const eligible: Scored[] = [];
  for (const entry of matched) {
    if (entry.rank.tier === MODEL_MATCH_TIER.providerPartial) {
      if (hasStrongMatch) continue;
      const count = partialCounts.get(entry.model.provider) ?? 0;
      if (count >= partialLimit) continue;
      partialCounts.set(entry.model.provider, count + 1);
    }
    eligible.push(entry);
  }

  return {
    items: eligible.slice(0, cap).map((entry) => entry.model.item),
    truncated: eligible.length > cap,
  };
}
