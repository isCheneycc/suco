import type { PermissionMode } from "./providers.ts";

/** When a mode cannot be applied, the closest stricter one (never emulate, fall back stricter). */
const STRICTER: Readonly<Record<PermissionMode, PermissionMode | null>> = {
  full: "review",
  review: "auto",
  auto: "ask",
  ask: "plan",
  plan: null,
};

/** Is `applied` the requested mode or one of its stricter fallbacks? */
export function atLeastAsStrict(applied: PermissionMode | null, requested: PermissionMode): boolean {
  for (let mode: PermissionMode | null = requested; mode; mode = STRICTER[mode]) if (mode === applied) return true;
  return false;
}

export type PermissionResolution =
  | { kind: "exact" | "stricter"; mode: PermissionMode }
  | { kind: "unsupported"; reason: "not_supported" | "would_degrade_to_plan" };

/** A write request may require more approvals, but must never silently become read-only. */
export function resolvePermissionMode(
  requested: PermissionMode,
  supported: readonly PermissionMode[],
): PermissionResolution {
  for (let mode: PermissionMode | null = requested; mode; mode = STRICTER[mode]) {
    if (mode === "plan" && requested !== "plan") break;
    if (supported.includes(mode)) return { kind: mode === requested ? "exact" : "stricter", mode };
  }
  return {
    kind: "unsupported",
    reason: requested !== "plan" && supported.includes("plan") ? "would_degrade_to_plan" : "not_supported",
  };
}
