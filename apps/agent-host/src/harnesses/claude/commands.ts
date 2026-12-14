// Claude's commands and skills from the CLI's list (`initializationResult().commands`). They share one list; a row
// Claude Code itself defines is marked `builtin`, and the rest (user, project and plugin skills and commands) are
// skills to Suco: `/name` works anywhere in a message for them. An MCP server's prompt (`name (MCP)`) is a
// command. A CLI that marks no row says nothing either way: all stay commands, as before.
import type { NativeCommand, Plugin } from "@suco/protocol";

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

export function claudeCommands(list: unknown): NativeCommand[] {
  const rows = (Array.isArray(list) ? list : []).map(obj);
  const marked = rows.some((c) => typeof c.builtin === "boolean");
  return rows.map((c) => {
    const name = str(c.name) ?? "";
    // The source only shows as a suffix such as " (user)".
    const description = str(c.description) ?? "";
    const source = /\(([^()]+)\)\s*$/.exec(description)?.[1] ?? null;
    const skill = marked && c.builtin !== true && !/\s\(MCP\)$/.test(name);
    return {
      name,
      description: source ? description.replace(/\s*\([^()]+\)\s*$/, "") : description,
      argumentHint: str(c.argumentHint) || null,
      kind: skill ? "skill" : "command",
      source,
    };
  });
}

/**
 * The plugins Claude reports (a reload's or `system/init`'s `plugins`), named as `claude plugin list` names them;
 * `null` when it reported no list.
 */
export function claudePlugins(list: unknown): Plugin[] | null {
  if (!Array.isArray(list)) return null;
  return list.map(obj).map((p) => ({
    id: str(p.source) ?? str(p.name) ?? "",
    name: str(p.name) ?? "",
    version: str(p.version),
  }));
}
