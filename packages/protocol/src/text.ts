import { z } from "zod";

// A lone UTF-16 surrogate survives JSON (as an escape) but SQLite stores U+FFFD in its place, so the event a
// subscriber received and the projection a snapshot reads would disagree. Every string that reaches the Host's
// storage is checked here first. (String.prototype.isWellFormed is ES2024; QuickJS may lack it.)
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function isWellFormedText(value: string): boolean {
  return !LONE_SURROGATE.test(value);
}

/** Replaces lone surrogates with U+FFFD, as SQLite would; for text the Host did not write itself (model output). */
export function toWellFormedText(value: string): string {
  return isWellFormedText(value) ? value : value.replace(new RegExp(LONE_SURROGATE.source, "g"), "\uFFFD");
}

/**
 * At most `max` UTF-16 units of `value`, never ending in half a surrogate pair; `ellipsis` marks a cut (and counts
 * toward `max`). Text cut with `slice` alone can end in a lone surrogate, which the Host's schemas refuse.
 */
export function cutText(value: string, max: number, ellipsis = ""): string {
  const limit = Math.floor(max);
  if (!(limit > 0)) return "";
  if (value.length <= limit) return value;
  if (ellipsis.length >= limit) return cutText(ellipsis, limit);
  let end = limit - ellipsis.length;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}${ellipsis}`;
}

/** At most `max` UTF-16 units from the end of `value`, never starting in half a surrogate pair. */
export function cutTextTail(value: string, max: number): string {
  const limit = Math.floor(max);
  if (!(limit > 0)) return "";
  if (value.length <= limit) return value;
  let start = value.length - limit;
  const first = value.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return value.slice(start);
}

/** A string schema that refuses lone surrogates. */
export const text = () => z.string().refine(isWellFormedText, "must be well-formed Unicode (no lone surrogates)");
