import {
  atLeastAsStrict,
  resolvePermissionMode,
  type PermissionMode,
  type PermissionResolution,
  type ProviderId,
} from "@suco/protocol";
import type { AppliedPermissionMode, HarnessAdapter } from "./contract.ts";

export interface PermissionCapabilityLookup {
  adapter(provider: ProviderId): Pick<HarnessAdapter, "capabilities" | "displayName"> | undefined;
}

export type ProviderPermissionCheck =
  | { kind: "unknown_provider" }
  | {
      kind: "supported";
      resolution: Extract<PermissionResolution, { kind: "exact" | "stricter" }>;
      mode: PermissionMode;
      supported: readonly PermissionMode[];
      displayName: string;
    }
  | {
      kind: "unsupported";
      reason: Extract<PermissionResolution, { kind: "unsupported" }>["reason"];
      supported: readonly PermissionMode[];
      displayName: string;
    };

/**
 * Evaluates whether a registered provider adapter can enforce `requested` without widening beyond it
 * or silently degrading a writable request into read-only `"plan"`.
 */
export function checkProviderPermission(
  providers: PermissionCapabilityLookup,
  provider: ProviderId,
  requested: PermissionMode,
): ProviderPermissionCheck {
  const adapter = providers.adapter(provider);
  if (!adapter) return { kind: "unknown_provider" };
  const supported = adapter.capabilities.permissionModes;
  const displayName = adapter.displayName || provider;
  const resolution = resolvePermissionMode(requested, supported);
  if (resolution.kind === "unsupported") {
    return { kind: "unsupported", reason: resolution.reason, supported, displayName };
  }
  return { kind: "supported", resolution, mode: resolution.mode, supported, displayName };
}

/**
 * Whether an actual runtime-applied permission mode satisfies the requested ceiling:
 * - Never `null` (unconfirmed),
 * - Never looser than `requested`,
 * - Never silently read-only `"plan"` when `requested` is a writable mode.
 */
export function satisfiesPermissionMode(
  actual: PermissionMode | null,
  requested: PermissionMode,
): actual is PermissionMode {
  if (actual === null) return false;
  if (actual === "plan" && requested !== "plan") return false;
  return atLeastAsStrict(actual, requested);
}

/**
 * Whether an already-running turn whose applied mode moved from `beforeApplied` to `afterApplied` may
 * continue under a newly requested ceiling `requested`.
 * - Allowed when `afterApplied` satisfies `requested` (exact or stricter non-plan fallback).
 * - Also allowed when the turn was already running in read-only `"plan"` and stays in `"plan"` while
 *   future turns are loosened to a writable mode (e.g. providers whose overrides apply on the next turn).
 * - Never allowed when `afterApplied` is unconfirmed, looser than `requested`, or silently degrades a
 *   running writable turn into read-only `"plan"`.
 */
export function canContinueRunningTurn(
  beforeApplied: PermissionMode | null,
  afterApplied: PermissionMode | null,
  requested: PermissionMode,
): boolean {
  if (satisfiesPermissionMode(afterApplied, requested)) return true;
  return beforeApplied === "plan" && afterApplied === "plan" && requested !== "plan";
}

/**
 * Opening acknowledgement for `HarnessAdapter.openSession`: a successful open guarantees the passed mode
 * unless the runtime explicitly reports `appliedPermissionMode`, in which case that value is authoritative.
 */
export function openingAppliedPermissionMode(
  requestedTargetMode: PermissionMode,
  reported: AppliedPermissionMode | undefined,
): AppliedPermissionMode {
  return reported ?? { current: requestedTargetMode, next: requestedTargetMode };
}

/**
 * Factual, non-escalating diagnostic explaining why `provider` cannot execute under `requested`.
 * Lists supported modes and reason without ever suggesting that a caller or model escalate permissions.
 */
export function describeUnsupportedPermission(
  provider: ProviderId,
  requested: PermissionMode,
  check: Extract<ProviderPermissionCheck, { kind: "unsupported" }>,
): string {
  const modes = check.supported.length > 0 ? check.supported.join(", ") : "none";
  if (check.reason === "would_degrade_to_plan") {
    return `${check.displayName} (${provider}) cannot run writable permission mode "${requested}" without degrading to read-only "plan" (supported permission modes: ${modes})`;
  }
  return `${check.displayName} (${provider}) does not support permission mode "${requested}" within the current permission grant (supported permission modes: ${modes})`;
}

/** Factual diagnostic explaining why a runtime-reported mode does not satisfy `requested`. */
export function describeInvalidAppliedPermission(
  provider: ProviderId,
  requested: PermissionMode,
  actual: PermissionMode | null,
): string {
  if (actual === null) {
    return `${provider} did not confirm an effective permission mode for "${requested}"`;
  }
  if (actual === "plan" && requested !== "plan") {
    return `${provider} applied read-only "plan" for writable permission mode "${requested}"`;
  }
  return `${provider} applied "${actual}", which is looser than requested permission mode "${requested}"`;
}
