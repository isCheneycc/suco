// Searching every conversation's messages (⌘K) and single-thread messages (⌘F): user messages and assistant
// replies matched against the initially visible text each conversation shows. FTS5 + sparse `item_search_text`
// narrow candidates without scanning or recompiling historical UI blocks on each keystroke; Stage 2 verifies
// the exact visible text and builds the snippet, so hidden markers, hidden UI branches, raw UI JSON keys, and
// hidden system/agent messages never match.
import {
  cutText,
  IN_THREAD_SEARCH_DEFAULT_RESULTS,
  type MessageSearchHit,
  THREAD_SEARCH_DEFAULT_RESULTS,
  THREAD_SEARCH_SNIPPET_MAX,
  type ThreadSearchHit,
} from "@suco/protocol";
import type { Database } from "../storage/db.ts";
import { readBackfillCursor } from "./ftsBackfill.ts";
import { shownMessageText } from "./projection.ts";

export { shownMessageText };

/** Limit SQL filtering to a few terms. The final match always checks the entire query. */
const MAX_SEARCH_TERMS = 8;
/** Minimum Unicode code points required for SQLite FTS5 trigram substring lookup. */
const FTS_TRIGRAM_MIN_CODEPOINTS = 3;
/** How much of the text before the match a snippet keeps, when the match is not near the start. */
const SNIPPET_BEFORE = 60;
const ELLIPSIS = "…";

/** Shared SQL predicates for Stage-1 candidate filtering on `items i` + `LEFT JOIN item_search_text s`. */
const MARKED_MESSAGE_SQL = "(instr(i.content, '{suco-model') > 0 OR instr(i.content, '[suco-thread:') > 0)";
const UNBACKFILLED_ASSISTANT_UI_SQL =
  "(s.item_rowid IS NULL AND i.kind = 'assistant_message' AND (i.content LIKE '%suco-ui%' OR i.content LIKE '%openui%' OR instr(i.content, '\"blocks\"') > 0))";
/**
 * Length-counted ASCII case-insensitive substring check (`instr(lower(...), lower(?))`):
 * unlike SQLite `LIKE`, preserves embedded `U+0000` (NUL) bytes without truncating the haystack or pattern,
 * and matches `%`, `_`, `\` literally without escaping.
 */
const SEARCH_BODY_SQL = "coalesce(s.body, json_extract(i.content, '$.text'))";
const SEARCH_TEXT_INSTR_TERM_SQL = `instr(lower(${SEARCH_BODY_SQL}), lower(?)) > 0`;

interface SearchRow {
  id: string;
  thread_id: string;
  ordinal: number;
  kind: string;
  content: string | null;
  search_text: string | null;
  created_at: number;
}

interface SearchIndexState {
  readonly ftsReady: boolean;
  readonly pendingRange: PendingBackfillRange | null;
}

/** `term` quoted as an FTS5 phrase literal so punctuation (`%`, `_`, `\`, `"`, `:`, `-`) matches literally. */
export function ftsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

const codePointCount = (value: string): number => [...value].length;

/** True when `value` contains any non-ASCII code point with distinct upper/lower case (beyond SQLite ASCII lower). */
function hasNonAsciiCasedChar(value: string): boolean {
  for (const ch of value) {
    if (ch.codePointAt(0)! > 0x7f && ch.toLowerCase() !== ch.toUpperCase()) return true;
  }
  return false;
}

/** SQLite lower() covers ASCII and FTS5's case table can lag JS. Skip non-ASCII
 * letters with case mappings, plus U+0307 which can be introduced by lowercasing İ.
 */
function threadSearchFragments(term: string): string[] {
  const chars = [...term.toLowerCase()];
  const runs: string[] = [];
  let start = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (hasNonAsciiCasedChar(ch) || ch === "\u0307") {
      if (i > start) runs.push(chars.slice(start, i).join(""));
      start = i + 1;
    }
  }
  if (start < chars.length) runs.push(chars.slice(start).join(""));
  return runs;
}

/** Preserve selective words such as "api" and "token". Only rows with K (k) or İ
 * (i + U+0307) can require extra ASCII matches. İ can supply only a fragment's final i. */
function extraCaseCandidates(parts: readonly string[]): string {
  let sql = "";
  if (parts.some((part) => part.includes("k"))) sql += ` OR instr(${SEARCH_BODY_SQL}, 'K') > 0`;
  if (parts.some((part) => part.endsWith("i"))) sql += ` OR instr(${SEARCH_BODY_SQL}, 'İ') > 0`;
  return sql;
}

/** FTS5 parses MATCH as a C string. Use complete trigrams on either side of NUL. */
function ftsFilterTerms(parts: readonly string[]): string[] {
  const segments = parts.flatMap((part) => part.split("\0"));
  return [...new Set(segments.filter((s) => codePointCount(s) >= FTS_TRIGRAM_MIN_CODEPOINTS))].slice(
    0,
    MAX_SEARCH_TERMS,
  );
}

/** Runs of white space as one space, trimmed: a message's lines read as one line, as a query's words. */
const flatten = (text: string) => text.replace(/\s+/g, " ").trim();

function extractSearchTerms(query: string): string[] {
  return [...new Set(flatten(query).split(" "))].filter((t) => t !== "").slice(0, MAX_SEARCH_TERMS);
}

function readSearchIndexState(db: Database): SearchIndexState {
  const backfill = readBackfillCursor(db);
  return {
    ftsReady: backfill === null,
    pendingRange:
      backfill && backfill.cursor < backfill.target ? { cursor: backfill.cursor, target: backfill.target } : null,
  };
}

/**
 * Where `query` is in `text` (both flattened), ignoring case, and the part of `text` around it, at most
 * `THREAD_SEARCH_SNIPPET_MAX` long; `null` when it is not there.
 */
export function snippetOf(text: string, query: string): Pick<MessageSearchHit, "snippet" | "match"> | null {
  const flat = flatten(text);
  const q = flatten(query);
  if (q === "") return null;
  const lower = flat.toLowerCase();
  const at = lower.indexOf(q.toLowerCase());
  if (at < 0) return null;
  // Case folding that changed the length (a few letters outside ASCII) leaves offsets into `lower` meaningless in
  // `flat`: the snippet then starts at the text's start and says nothing of where the match is.
  if (lower.length !== flat.length) {
    return { snippet: cutText(flat, THREAD_SEARCH_SNIPPET_MAX, ELLIPSIS), match: null };
  }
  let start = at <= SNIPPET_BEFORE ? 0 : at - SNIPPET_BEFORE;
  // Never in the middle of a surrogate pair.
  const first = flat.charCodeAt(start);
  if (start > 0 && first >= 0xdc00 && first <= 0xdfff) start -= 1;
  const prefix = start > 0 ? ELLIPSIS : "";
  const rest = flat.slice(start);
  const room = THREAD_SEARCH_SNIPPET_MAX - prefix.length;
  const snippet = prefix + cutText(rest, room, ELLIPSIS);
  const matchStart = prefix.length + (at - start);
  // A match longer than the snippet holds is marked as far as it shows, not over the closing ellipsis.
  const shownEnd = rest.length > room ? snippet.length - ELLIPSIS.length : snippet.length;
  const length = Math.min(q.length, shownEnd - matchStart);
  return { snippet, match: length > 0 ? { start: matchStart, length } : null };
}

export interface MessageSearchOptions {
  includeArchived?: boolean;
  limit?: number;
}

export interface MessageSearchCandidateQuery {
  readonly mode: "fts" | "short" | "backfill_fallback";
  readonly sql: string;
  readonly params: readonly (string | number)[];
}

export interface PendingBackfillRange {
  readonly cursor: number;
  readonly target: number;
}

/**
 * Shared `LEFT JOIN item_search_text` clause for Stage 1 and Stage 2 of both global ⌘K and in-thread ⌘F search:
 * while a resumable backfill is pending (`cursor < target`), treats unbackfilled rows in
 * `(cursor, target]` as missing from `item_search_text` so stale pre-upgrade projections are
 * never trusted, while already-processed (`<= cursor`) and post-upgrade (`> target`) rows keep
 * reusing their fresh sparse projections.
 */
function searchTextLeftJoin(pendingRange?: PendingBackfillRange | null): {
  readonly sql: string;
  readonly params: readonly number[];
} {
  if (pendingRange && pendingRange.cursor < pendingRange.target) {
    return {
      sql: "LEFT JOIN item_search_text s ON s.item_rowid = i.rowid AND (i.rowid <= ? OR i.rowid > ?)",
      params: [pendingRange.cursor, pendingRange.target],
    };
  }
  return {
    sql: "LEFT JOIN item_search_text s ON s.item_rowid = i.rowid",
    params: [],
  };
}

/**
 * Shared Stage-2 primary-key reader for both global ⌘K and in-thread ⌘F search:
 * skips fetching `i.content` when an assistant row has a trusted sparse `item_search_text.body`
 * (respecting `pendingRange` so `(cursor, target]` still falls back to live projection).
 */
function createSearchRowReader(db: Database, pendingRange: PendingBackfillRange | null) {
  const join = searchTextLeftJoin(pendingRange);
  const fetchByRowid = db.prepare(
    `SELECT i.id, i.thread_id, i.ordinal, i.kind,
       CASE WHEN i.kind = 'assistant_message' AND s.body IS NOT NULL THEN NULL ELSE i.content END AS content,
       s.body AS search_text,
       i.created_at
     FROM items i
     ${join.sql}
     WHERE i.rowid = ?`,
  );
  return (rid: number): SearchRow | undefined => fetchByRowid.get(...join.params, rid) as SearchRow | undefined;
}

/**
 * Shared Stage-2 visible-text resolver: reuses trusted `item_search_text.body` for assistant UI/blocks rows
 * without parsing JSON or recompiling OpenUI/legacy UI, and falls back to live `shownMessageText` for plain,
 * user, or unbackfilled `(cursor, target]` rows.
 */
function resolveShownSearchRowText(row: Pick<SearchRow, "kind" | "content" | "search_text">): string | null {
  if (row.kind === "assistant_message" && row.search_text !== null) {
    return row.search_text;
  }
  if (row.content === null) return null;
  let content: unknown;
  try {
    content = JSON.parse(row.content);
  } catch {
    return null;
  }
  return shownMessageText(row.kind, content);
}

/**
 * Builds the Stage-1 lightweight `(rid)` candidate query for global ⌘K `searchMessages`:
 * - `fts`: drives from `items_fts` (already indexed with projected assistant UI/blocks text) unioned with
 *   `items_search_marked`, sorting only lightweight `(created_at, id, rid)` before Stage-2 hydration.
 * - `short`: streams newest-first via `items_search_order` with `coalesce(s.body, json_extract(i.content, '$.text'))`
 *   so short (<3 code point) queries match projected UI/blocks text in SQL without recompiling historical UI.
 * - `backfill_fallback`: used only while `items_fts_backfill` is pending, excluding `(cursor, target]` from
 *   `item_search_text` so unbackfilled/stale assistant UI/blocks rows (`s.item_rowid IS NULL`) go to Stage 2
 *   for live projection while already-backfilled and post-upgrade rows still use `s.body`.
 */
export function buildMessageSearchQuery(
  terms: readonly string[],
  includeArchived: boolean,
  ftsReady: boolean,
  pendingRange?: PendingBackfillRange | null,
): MessageSearchCandidateQuery {
  const archivedFlag = includeArchived ? 1 : 0;
  const ftsTerms = ftsReady ? ftsFilterTerms(terms) : [];
  if (ftsTerms.length > 0) {
    const matchExpr = ftsTerms.map(ftsPhrase).join(" AND ");
    return {
      mode: "fts",
      sql: `WITH candidates(rid) AS MATERIALIZED (
              SELECT rowid AS rid FROM items_fts WHERE items_fts MATCH ?
              UNION
              SELECT rowid AS rid FROM items INDEXED BY items_search_marked
              WHERE kind IN ('user_message', 'assistant_message')
                AND (instr(content, '{suco-model') > 0 OR instr(content, '[suco-thread:') > 0)
            )
            SELECT i.rowid AS rid
            FROM candidates c
            CROSS JOIN items i ON i.rowid = c.rid
            JOIN threads t ON t.id = i.thread_id
            WHERE i.kind IN ('user_message', 'assistant_message')
              AND (? = 1 OR t.archived_at IS NULL) AND t.origin <> 'side'
            ORDER BY i.created_at DESC, i.id DESC`,
      params: [matchExpr, archivedFlag],
    };
  }

  const join = ftsReady ? searchTextLeftJoin(null) : searchTextLeftJoin(pendingRange);
  const matchTerms = terms.map(() => SEARCH_TEXT_INSTR_TERM_SQL).join(" AND ");
  // SQLite lower() is ASCII-only, so for non-ASCII cased queries keep already-projected UI rows eligible
  // for Stage-2 JS matching (reusing s.body without recompiling) while leaving plain/CJK/ASCII on SQL matching.
  const projectedUiNonAsciiCase = terms.some(hasNonAsciiCasedChar) ? " OR s.item_rowid IS NOT NULL" : "";
  const unbackfilledUi = ftsReady ? "" : ` OR ${UNBACKFILLED_ASSISTANT_UI_SQL}`;
  return {
    mode: ftsReady ? "short" : "backfill_fallback",
    sql: `SELECT i.rowid AS rid
          FROM items i
          JOIN threads t ON t.id = i.thread_id
          ${join.sql}
          WHERE i.kind IN ('user_message', 'assistant_message')
            AND (? = 1 OR t.archived_at IS NULL) AND t.origin <> 'side'
            AND ((${matchTerms}) OR ${MARKED_MESSAGE_SQL} OR json_array_length(i.content, '$.resources') > 0${projectedUiNonAsciiCase}${unbackfilledUi})
          ORDER BY i.created_at DESC, i.id DESC`,
    params: [...join.params, archivedFlag, ...terms],
  };
}

/** Messages matching `query`, newest first, at most `limit`; `hasMore` when more match. */
export function searchMessages(
  db: Database,
  query: string,
  options: MessageSearchOptions = {},
): { hits: MessageSearchHit[]; hasMore: boolean } {
  const limit = options.limit ?? THREAD_SEARCH_DEFAULT_RESULTS;
  const includeArchived = options.includeArchived ?? true;
  const terms = extractSearchTerms(query);
  if (terms.length === 0) return { hits: [], hasMore: false };

  const { ftsReady, pendingRange } = readSearchIndexState(db);
  const candidateQuery = buildMessageSearchQuery(terms, includeArchived, ftsReady, pendingRange);
  const candidateRows = db.prepare(candidateQuery.sql).iterate(...candidateQuery.params);
  const readRow = createSearchRowReader(db, pendingRange);

  const hits: MessageSearchHit[] = [];
  let hasMore = false;
  for (const rawCandidate of candidateRows) {
    const { rid } = rawCandidate as unknown as { rid: number };
    const row = readRow(rid);
    if (!row) continue;
    const shown = resolveShownSearchRowText(row);
    const found = shown === null ? null : snippetOf(shown, query);
    if (!found) continue;
    if (hits.length === limit) {
      hasMore = true;
      break;
    }
    hits.push({
      threadId: row.thread_id,
      itemId: row.id,
      ordinal: row.ordinal,
      kind: row.kind as MessageSearchHit["kind"],
      ...found,
      createdAt: row.created_at,
    });
  }
  return { hits, hasMore };
}

export interface ThreadMessageSearchOptions {
  beforeOrdinal?: number;
  limit?: number;
}

export interface ThreadSearchCandidateQuery {
  readonly mode: "fts" | "short" | "thread_scan" | "backfill_fallback";
  readonly sql: string;
  readonly params: readonly (string | number)[];
}

interface CandidateRow {
  ord: number;
  rid: number;
}

/**
 * Projects one item's initially visible text for single-thread `⌘F` search (`thread.search`):
 * shares the exact same initial visible projection as global `⌘K` `shownMessageText`.
 */
export function shownThreadMessageText(kind: string, content: unknown): string | null {
  return shownMessageText(kind, content);
}

/**
 * Builds the Stage-1 lightweight `(ord, rid)` candidate query for `thread.search`:
 * - Always binds `i.thread_id = ?` and `i.ordinal < ?` before any union or sort (never materializes global FTS rows).
 * - Projects ONLY `(i.ordinal AS ord, i.rowid AS rid)` so no large `i.content` payload ever enters a temp B-tree.
 * - Restrict candidates only by fragments guaranteed to survive JS lowercase matching. Use FTS when
 *   ready and eligible, otherwise search the projected body with instr() and include pending UI rows.
 *   If no fragment is usable, let Stage 2 check the thread in ordinal order using the same sparse projections.
 */
export function buildThreadSearchCandidateQuery(
  threadId: string,
  before: number,
  terms: readonly string[],
  ftsReady: boolean,
  pendingRange?: PendingBackfillRange | null,
): ThreadSearchCandidateQuery {
  const fragments = terms.flatMap(threadSearchFragments);
  const ftsSegments = ftsReady ? ftsFilterTerms(fragments) : [];
  if (ftsSegments.length > 0) {
    const matchExpr = ftsSegments.map(ftsPhrase).join(" AND ");
    return {
      mode: "fts",
      sql: `SELECT i.ordinal AS ord, i.rowid AS rid
            FROM items_fts
            CROSS JOIN items i ON i.rowid = items_fts.rowid
            WHERE items_fts MATCH ?
              AND i.thread_id = ?
              AND i.ordinal < ?
              AND i.kind IN ('user_message', 'assistant_message')
            UNION
            SELECT i.ordinal AS ord, i.rowid AS rid
            FROM items i
            LEFT JOIN item_search_text s ON s.item_rowid = i.rowid
            WHERE i.thread_id = ?
              AND i.ordinal < ?
              AND i.kind IN ('user_message', 'assistant_message')
              AND (CASE WHEN s.item_rowid IS NULL THEN ${MARKED_MESSAGE_SQL} ELSE 0 END${extraCaseCandidates(ftsSegments)})
            ORDER BY ord DESC`,
      params: [matchExpr, threadId, before, threadId, before],
    };
  }

  const sqlSubstrings = [...new Set(fragments)].slice(0, MAX_SEARCH_TERMS);
  if (sqlSubstrings.length === 0) {
    return {
      mode: "thread_scan",
      sql: `SELECT i.ordinal AS ord, i.rowid AS rid
            FROM items i
            WHERE i.thread_id = ?
              AND i.ordinal < ?
              AND i.kind IN ('user_message', 'assistant_message')
            ORDER BY i.ordinal DESC`,
      params: [threadId, before],
    };
  }

  const join = ftsReady ? searchTextLeftJoin(null) : searchTextLeftJoin(pendingRange);
  const matchTerms = sqlSubstrings.map(() => SEARCH_TEXT_INSTR_TERM_SQL).join(" AND ");
  const unbackfilledUi = ftsReady ? "" : ` OR ${UNBACKFILLED_ASSISTANT_UI_SQL}`;
  return {
    mode: ftsReady ? "short" : "backfill_fallback",
    sql: `SELECT i.ordinal AS ord, i.rowid AS rid
          FROM items i
          ${join.sql}
          WHERE i.thread_id = ?
            AND i.ordinal < ?
            AND i.kind IN ('user_message', 'assistant_message')
            AND ((${matchTerms})${extraCaseCandidates(sqlSubstrings)} OR (s.item_rowid IS NULL AND ${MARKED_MESSAGE_SQL}) OR (i.kind = 'user_message' AND json_array_length(i.content, '$.resources') > 0)${unbackfilledUi})
          ORDER BY i.ordinal DESC`,
    params: [...join.params, threadId, before, ...sqlSubstrings],
  };
}

/**
 * Single-conversation messages matching `query` (in-thread ⌘F), newest ordinal first (`ORDER BY ordinal DESC`),
 * at most `limit`; `hasMore` when older matching messages remain.
 * Two-stage execution:
 * 1. Lightweight thread-scoped `(ord, rid)` candidate stream (`ORDER BY ord DESC`, never sorting `i.content`).
 * 2. Primary-key `WHERE rowid = ?` hydration reusing trusted sparse `item_search_text.body` (and falling back to
 *    live projection only for plain/user/unbackfilled `(cursor, target]` rows), stopping once `limit + 1` hits match.
 * Searches all thread origins (including side chats, child threads, and archived threads).
 * Note: rolled-back turns/items are physically deleted from `items` and `items_fts` by the projector while
 * `threads.ordinal_floor` only prevents reusing discarded ordinals for future writes, so pre-rollback surviving
 * items (`ordinal < ordinal_floor`) remain searchable and rolled-back items never reappear.
 */
export function searchThreadMessages(
  db: Database,
  threadId: string,
  query: string,
  options: ThreadMessageSearchOptions = {},
): { hits: ThreadSearchHit[]; hasMore: boolean } {
  const limit = options.limit ?? IN_THREAD_SEARCH_DEFAULT_RESULTS;
  const before = options.beforeOrdinal ?? Number.MAX_SAFE_INTEGER;
  const terms = extractSearchTerms(query);
  if (terms.length === 0) return { hits: [], hasMore: false };

  if (db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId) === undefined) {
    return { hits: [], hasMore: false };
  }

  const { ftsReady, pendingRange } = readSearchIndexState(db);
  const candidateQuery = buildThreadSearchCandidateQuery(threadId, before, terms, ftsReady, pendingRange);
  const candidateRows = db.prepare(candidateQuery.sql).iterate(...candidateQuery.params);
  const readRow = createSearchRowReader(db, pendingRange);

  const hits: ThreadSearchHit[] = [];
  let hasMore = false;
  for (const rawCandidate of candidateRows) {
    const candidate = rawCandidate as unknown as CandidateRow;
    const row = readRow(candidate.rid);
    if (!row) continue;
    const shown = resolveShownSearchRowText(row);
    const found = shown === null ? null : snippetOf(shown, query);
    if (!found) continue;
    if (hits.length === limit) {
      hasMore = true;
      break;
    }
    hits.push({
      itemId: row.id,
      ordinal: row.ordinal,
      kind: row.kind as ThreadSearchHit["kind"],
      ...found,
      createdAt: row.created_at,
    });
  }
  return { hits, hasMore };
}
