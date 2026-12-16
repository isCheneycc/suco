// Redacts provider-native thread locators from diagnostics shared with clients or persisted in shared history,
// while preserving RPC method names, error codes, failure reasons, and normal prose.

export const NATIVE_THREAD_PLACEHOLDER = "[native-thread]";

/** Minimum length for standalone token-boundary replacement; shorter IDs (e.g. test fixtures like "a") only redact in locator context. */
const STANDALONE_MIN_LENGTH = 6;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replaces known provider-native thread IDs in `text` with `[native-thread]`.
 * - IDs of length >= 6 are matched at identifier boundaries (`(?<![A-Za-z0-9_-])...(?![A-Za-z0-9_-])`).
 * - Shorter IDs (< 6) are matched only after explicit locator keywords (`thread|session|conversation|rollout|id`)
 *   so common English words like "a" or "in" are never corrupted.
 */
export function redactNativeIds(text: string, ids: Iterable<string>): string {
  if (!text) return text;
  const unique = [...new Set([...ids].map((id) => id.trim()).filter((id) => id.length > 0))].toSorted(
    (a, b) => b.length - a.length,
  );
  if (unique.length === 0) return text;
  let result = text;
  for (const id of unique) {
    const escaped = escapeRegExp(id);
    if (id.length >= STANDALONE_MIN_LENGTH) {
      const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "g");
      result = result.replace(pattern, NATIVE_THREAD_PLACEHOLDER);
    } else {
      const pattern = new RegExp(
        `(?<=\\b(?:thread|session|conversation|rollout|id)\\s+['"]?)${escaped}(?=['"]?(?![A-Za-z0-9_-]))`,
        "gi",
      );
      result = result.replace(pattern, NATIVE_THREAD_PLACEHOLDER);
    }
  }
  return result;
}

/**
 * Walks `error`, its `cause` chain, and `AggregateError.errors` to collect any `{ nativeThreadId }` metadata
 * attached by internal harness diagnostics.
 */
export function extractCauseNativeIds(error: unknown): string[] {
  const collected = new Set<string>();
  const visited = new Set<unknown>();
  const stack: unknown[] = [error];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || visited.has(current)) continue;
    visited.add(current);
    const record = current as { nativeThreadId?: unknown; cause?: unknown; errors?: unknown };
    if (typeof record.nativeThreadId === "string" && record.nativeThreadId.trim().length > 0) {
      collected.add(record.nativeThreadId.trim());
    }
    if (record.cause !== undefined) stack.push(record.cause);
    if (Array.isArray(record.errors)) {
      for (const inner of record.errors) stack.push(inner);
    }
  }
  return [...collected];
}
