// What fills a Claude conversation's context, by kind: `getContextUsage` rows that occupy the window.
// The free space, the compaction reserve and deferred (not loaded) tool schemas are not content.
import type { ContextCategory } from "@suco/protocol";

/**
 * The rows that hold content, largest first. None when the CLI sent none, or any row it does not classify (`kind`):
 * guessing would count the free space or the compaction reserve as used, so the overview shows the total alone.
 */
export function contextCategories(rows: unknown): ContextCategory[] {
  if (!Array.isArray(rows)) return [];
  const classified = rows.every(
    (r) => r && typeof r === "object" && typeof (r as { kind?: unknown }).kind === "string",
  );
  if (!classified) return [];
  const out: ContextCategory[] = [];
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    if (row.kind !== "used") continue;
    const tokens = typeof row.tokens === "number" && Number.isFinite(row.tokens) ? Math.round(row.tokens) : 0;
    if (tokens <= 0) continue;
    out.push({
      id: typeof row.id === "string" ? row.id.slice(0, 64) : null,
      name: typeof row.name === "string" ? row.name.slice(0, 120) : "",
      tokens,
    });
  }
  return out.toSorted((a, b) => b.tokens - a.tokens).slice(0, 32);
}
