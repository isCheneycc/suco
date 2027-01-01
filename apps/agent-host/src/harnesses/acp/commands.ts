// Shared ACP `available_commands_update` / `initialize._meta.availableCommands` parsing.
import type { NativeCommand } from "@suco/protocol";

export interface AcpAvailableCommand {
  name?: unknown;
  description?: unknown;
  input?: { hint?: unknown } | null;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Parses ACP `availableCommands` items into Suco `NativeCommand[]` (stripping any leading `/`).
 * Returns `null` when the payload is malformed (not an array, or a non-empty array with zero valid entries)
 * so callers can distinguish a valid empty list `[]` from malformed updates without wiping cached commands.
 */
export function parseAcpAvailableCommands(raw: unknown, source: string): NativeCommand[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) return [];
  const out: NativeCommand[] = [];
  for (const entry of raw) {
    const cmd = entry as AcpAvailableCommand;
    const rawName = str(cmd?.name)?.trim() ?? "";
    if (!rawName) continue;
    const name = rawName.startsWith("/") ? rawName.slice(1) : rawName;
    if (!name) continue;
    out.push({
      name,
      description: str(cmd?.description) ?? "",
      argumentHint: str(obj(cmd?.input).hint),
      kind: "command",
      source,
    });
  }
  return out.length > 0 ? out : null;
}
