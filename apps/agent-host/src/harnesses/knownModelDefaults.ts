import type { Effort, ProviderId } from "@suco/protocol";

/**
 * Official documented default reasoning efforts for models whose provider discovery API does not report one.
 * Adapters must never import this table (dependency inversion): `ProviderRegistry` injects it at the composition layer.
 *
 * Verified sources:
 * - Antigravity (`antigravity.google/docs/models.md`, 2026-12-16):
 *   `gemini-4-neon` -> `"medium"`, `gemini-4-carbon` -> `"medium"`, `gemini-4-hydrogen` -> `"medium"`.
 * - Codex reports native `defaultReasoningEffort` via `model/list`; Claude remains unspecified (`null`).
 */
export const KNOWN_MODEL_DEFAULT_EFFORTS: Readonly<Record<string, Effort>> = {
  "antigravity/gemini-4-neon": "medium",
  "antigravity/gemini-4-carbon": "medium",
  "antigravity/gemini-4-hydrogen": "medium",
};

/** Looks up a model's static official default effort by `provider/model` (falling back to `provider/resolvedModel`). */
export function lookupKnownModelDefault(
  table: Readonly<Record<string, Effort>>,
  provider: ProviderId,
  modelId: string,
  resolvedModel?: string | null,
): Effort | null {
  return table[`${provider}/${modelId}`] ?? (resolvedModel ? table[`${provider}/${resolvedModel}`] : undefined) ?? null;
}
