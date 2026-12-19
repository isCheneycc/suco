// Searching every conversation's messages (⌘K): the user's own messages and the replies, matched against
// the text the conversation shows. SQLite narrows the rows with `LIKE` (each word of the query, its wildcards
// escaped, the values bound); the text as shown is then checked here, so a hidden marker (`{suco-model:…}`,
// `[suco-thread:…]`) or a message the conversation does not show never matches.
import {
  cutText,
  MessageResources,
  resourceName,
  type MessageSearchHit,
  shownText,
  THREAD_SEARCH_DEFAULT_RESULTS,
  THREAD_SEARCH_SNIPPET_MAX,
} from "@suco/protocol";
import type { Database } from "../storage/db.ts";
import { isItemsFtsReady } from "./ftsBackfill.ts";

/** Words of the query `LIKE` / FTS5 narrows by, at most: the rest only the check of the text as shown applies. */
const MAX_SEARCH_TERMS = 8;
/** Minimum Unicode code points required for SQLite FTS5 trigram substring lookup. */
const FTS_TRIGRAM_MIN_CODEPOINTS = 3;
/** How much of the text before the match a snippet keeps, when the match is not near the start. */
const SNIPPET_BEFORE = 60;
const ELLIPSIS = "…";

const SHOWN_USER_ORIGINS = new Set(["user", "agent"]);

interface SearchRow {
  id: string;
  thread_id: string;
  ordinal: number;
  kind: string;
  content: string;
  created_at: number;
}

/** `value` for `LIKE … ESCAPE '\'`: its own `%`, `_` and `\` match themselves. */
export function likeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** `term` quoted as an FTS5 phrase literal so punctuation (`%`, `_`, `\`, `"`, `:`, `-`) matches literally. */
export function ftsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

const codePointCount = (value: string): number => [...value].length;

/** Runs of white space as one space, trimmed: a message's lines read as one line, as a query's words. */
const flatten = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * What a matched item shows, as the conversation shows it; `null` for one it does not show: Suco's own notes (a
 * delegated task finished, a wake-up) and the note an agent leaves a model it invites to reply.
 */
export function shownMessageText(kind: string, content: unknown): string | null {
  if (typeof content !== "object" || content === null) return null;
  const c = content as Record<string, unknown>;
  if (typeof c.text !== "string") return null;
  if (kind === "assistant_message") return shownText(c.text, []);
  if (kind !== "user_message") return null;
  const origin = c.origin ?? "user";
  if (typeof origin !== "string" || !SHOWN_USER_ORIGINS.has(origin)) return null;
  const guest = c.guest as { invitedBy?: unknown } | undefined;
  if (guest?.invitedBy === "agent") return null;
  const references = Array.isArray(c.references) ? c.references.filter((r) => typeof r === "string") : [];
  const rawResources = c.resources;
  if (!Array.isArray(rawResources) || rawResources.length === 0) {
    return shownText(c.text, references);
  }
  const names = MessageResources.parse(rawResources).map(resourceName);
  return [shownText(c.text, references), ...names].join(" ");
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

/** Messages matching `query`, newest first, at most `limit`; `hasMore` when more match. */
export function searchMessages(
  db: Database,
  query: string,
  options: MessageSearchOptions = {},
): { hits: MessageSearchHit[]; hasMore: boolean } {
  const limit = options.limit ?? THREAD_SEARCH_DEFAULT_RESULTS;
  const includeArchived = options.includeArchived ?? true;
  const terms = [...new Set(flatten(query).split(" "))].filter((t) => t !== "").slice(0, MAX_SEARCH_TERMS);
  if (terms.length === 0) return { hits: [], hasMore: false };

  const ftsTerms = terms.filter((t) => codePointCount(t) >= FTS_TRIGRAM_MIN_CODEPOINTS);
  let rows: Iterable<unknown>;
  if (ftsTerms.length > 0 && isItemsFtsReady(db)) {
    const matchExpr = ftsTerms.map(ftsPhrase).join(" AND ");
    // Materialize the union of FTS5 hits and the partial-indexed hidden-marker subset, then drive
    // primary-key rowid lookups via CROSS JOIN so SQLite never falls back to scanning items_search_order.
    const statement = db.prepare(
      `WITH candidates(rid) AS MATERIALIZED (
         SELECT rowid AS rid FROM items_fts WHERE items_fts MATCH ?
         UNION
         SELECT rowid AS rid FROM items INDEXED BY items_search_marked
         WHERE kind IN ('user_message', 'assistant_message')
           AND (instr(content, '{suco-model') > 0 OR instr(content, '[suco-thread:') > 0)
       )
       SELECT i.id, i.thread_id, i.ordinal, i.kind, i.content, i.created_at
       FROM candidates c
       CROSS JOIN items i ON i.rowid = c.rid
       JOIN threads t ON t.id = i.thread_id
       WHERE i.kind IN ('user_message', 'assistant_message')
         AND (? = 1 OR t.archived_at IS NULL) AND t.origin <> 'side'
       ORDER BY i.created_at DESC, i.id DESC`,
    );
    rows = statement.iterate(matchExpr, includeArchived ? 1 : 0);
  } else {
    const like = terms.map(() => "json_extract(i.content, '$.text') LIKE ? ESCAPE '\\'").join(" AND ");
    // Short (<3 code points per term) queries bypass trigram FTS5 and stream newest-first via items_search_order.
    const marked = "instr(i.content, '{suco-model') > 0 OR instr(i.content, '[suco-thread:') > 0";
    const statement = db.prepare(
      `SELECT i.id, i.thread_id, i.ordinal, i.kind, i.content, i.created_at
       FROM items i JOIN threads t ON t.id = i.thread_id
       WHERE i.kind IN ('user_message', 'assistant_message')
         AND (? = 1 OR t.archived_at IS NULL) AND t.origin <> 'side'
         AND ((${like}) OR ${marked} OR json_array_length(i.content,'$.resources')>0)
       ORDER BY i.created_at DESC, i.id DESC`,
    );
    rows = statement.iterate(includeArchived ? 1 : 0, ...terms.map((t) => `%${likeLiteral(t)}%`));
  }

  const hits: MessageSearchHit[] = [];
  let hasMore = false;
  for (const raw of rows) {
    const row = raw as unknown as SearchRow;
    let content: unknown;
    try {
      content = JSON.parse(row.content);
    } catch {
      continue;
    }
    const shown = shownMessageText(row.kind, content);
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
