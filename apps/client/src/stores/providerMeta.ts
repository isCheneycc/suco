// Provider self-description and capability lookups from `ProviderSnapshot[]`. Pure (no NSH imports) so node:test
// covers it; components pass `providers()` so unknown or uninstalled historical providers still degrade cleanly.
import type {
  PermissionMode,
  ProviderId,
  ProviderSnapshot,
  ProviderUpdateErrorCode,
  ProviderUpdateInfo,
  ProviderUpdateReasonCode,
  StructuredTextParams,
} from "@suco/protocol";
import { currentLocale, tr } from "./i18n.ts";

export type ProviderCapabilities = ProviderSnapshot["capabilities"];
export type ProviderSkillPrefix = ProviderCapabilities["skillPrefix"];
export type ProviderSkillPosition = NonNullable<ProviderCapabilities["skillPosition"]>;
export type ProviderAccent = ProviderCapabilities["accent"];

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  steer: false,
  planMode: false,
  contextBreakdown: false,
  promptSuggestions: false,
  ultracode: false,
  skillPrefix: "/",
  skillPosition: "anywhere",
  directGoalClear: false,
  accent: "foreground",
  mcpStatus: true,
};

/** Capitalizes a provider id (`"gemini"` → `"Gemini"`) when no snapshot or `displayName` is available. */
export function fallbackProviderName(provider: ProviderId): string {
  return provider ? `${provider[0]!.toUpperCase()}${provider.slice(1)}` : provider;
}

export function findProvider(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  provider: ProviderId | null | undefined,
): ProviderSnapshot | undefined {
  if (!provider || !snapshots) return undefined;
  return snapshots.find((s) => s.provider === provider);
}

/** Display name from the provider's snapshot, falling back to capitalized `provider` id for removed/historical ones. */
export function providerDisplayName(
  provider: ProviderId,
  snapshots?: readonly (Pick<ProviderSnapshot, "provider"> & Partial<Pick<ProviderSnapshot, "displayName">>)[] | null,
): string {
  const name = snapshots?.find((s) => s.provider === provider)?.displayName?.trim();
  return name ? name : fallbackProviderName(provider);
}

/** Static capabilities declared by the provider, or safe defaults when the provider is unknown or still loading. */
export function providerCapabilities(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): ProviderCapabilities {
  return findProvider(snapshots, provider)?.capabilities ?? DEFAULT_CAPABILITIES;
}

/** Prefix used to invoke native skills in message text (`/` or `$`). */
export function providerSkillPrefix(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): ProviderSkillPrefix {
  return providerCapabilities(provider, snapshots).skillPrefix;
}

/** Where native skills (`kind: "skill"`) trigger reliably (`"anywhere"` or `"leading"`). */
export function providerSkillPosition(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): ProviderSkillPosition {
  return providerCapabilities(provider, snapshots).skillPosition ?? "anywhere";
}

/** Whether the provider uses project-relative `@.agents/skills/<name>/SKILL.md` file references (declared by adapter). */
export function providerSupportsSkillFileReferences(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): boolean {
  return providerCapabilities(provider, snapshots).skillFileReferences === true;
}

/** Brand text accent for model mentions and delegation headers (`primary` or `foreground`). */
export function providerAccent(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): ProviderAccent {
  return providerCapabilities(provider, snapshots).accent;
}

/** Whether the provider clears goals directly via RPC rather than sending `/goal clear` as a message. */
export function providerDirectGoalClear(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): boolean {
  return providerCapabilities(provider, snapshots).directGoalClear;
}

/** Native permission-mode description declared by the provider for `mode`, or `null` when omitted. */
export function providerNativeModeLabel(
  provider: ProviderId,
  mode: PermissionMode,
  snapshots?: readonly ProviderSnapshot[] | null,
): string | null {
  const caps = providerCapabilities(provider, snapshots);
  const descriptor = caps.nativeModeDescriptors?.[mode];
  if (descriptor) {
    if (descriptor.noteCode === "session_auto_approve") {
      return tr("provider.nativeMode.sessionAutoApprove", { mode: descriptor.mode });
    }
    return descriptor.mode;
  }
  return caps.nativeModes?.[mode] ?? null;
}

/** Reads a provider's permission-mode override safely without touching `Object.prototype` keys like `"constructor"`. */
export function providerPermissionOverride(
  modes: Readonly<Record<string, PermissionMode | null | undefined>>,
  provider: ProviderId | null | undefined,
): PermissionMode | null {
  if (!provider || !Object.hasOwn(modes, provider)) return null;
  return modes[provider] ?? null;
}

export type ProviderMcpStatusCapability =
  | { state: "loading" }
  | { state: "supported" }
  | { state: "unsupported"; hint: string };

/**
 * Whether `provider` supports live MCP status queries. Distinguishes "provider snapshots not loaded yet"
 * (`loading`) from known support (`supported` / `unsupported`) so the overview never flashes an invalid button
 * before the first providers frame arrives; legacy snapshots lacking `mcpStatus` still default to `supported`.
 */
export function providerMcpStatusCapability(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): ProviderMcpStatusCapability {
  if (!snapshots) return { state: "loading" };
  const caps = providerCapabilities(provider, snapshots);
  if (caps.mcpStatus === false) {
    if (caps.mcpStatusHintCode === "antigravity_acp_unsupported") {
      return { state: "unsupported", hint: tr("provider.mcpHint.antigravityAcpUnsupported") };
    }
    const hint = caps.mcpStatusHint?.trim();
    return { state: "unsupported", hint: hint || tr("provider.mcpUnsupportedDefault") };
  }
  return { state: "supported" };
}

/** Whether `provider` is turned off in Settings › 提供方. */
export function isProviderDisabled(
  provider: ProviderId | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): boolean {
  if (!provider || !disabledProviders || disabledProviders.length === 0) return false;
  return disabledProviders.includes(provider);
}

/** Filters `snapshots` to providers that are enabled in settings. */
export function enabledProviders(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): ProviderSnapshot[] {
  if (!snapshots) return [];
  if (!disabledProviders || disabledProviders.length === 0) return [...snapshots];
  const disabled = new Set(disabledProviders);
  return snapshots.filter((s) => !disabled.has(s.provider));
}

/** Current CLI version reported by `snapshot.status`, when known. */
export function providerCurrentVersion(snapshot: ProviderSnapshot | null | undefined): string | null {
  if (!snapshot) return null;
  return "version" in snapshot.status ? snapshot.status.version : null;
}

/**
 * Applies a batch of provider enable/disable overrides (`true` = enabled, `false` = disabled)
 * onto an existing `disabledProviders` list without clobbering unrelated entries.
 */
export function applyDisabledProviderOverrides(
  base: readonly ProviderId[],
  overrides: ReadonlyMap<ProviderId, boolean>,
): ProviderId[] {
  const next = new Set(base);
  for (const [provider, enabled] of overrides) {
    if (enabled) next.delete(provider);
    else next.add(provider);
  }
  return [...next];
}

/**
 * True only when both the local installed version and upstream version are known and no update is pending.
 * Never reports "up to date" for uninstalled, errored, or version-unknown providers.
 */
export function isProviderUpToDate(
  currentVersion: string | null,
  info: ProviderUpdateInfo | null | undefined,
): boolean {
  return (
    currentVersion !== null &&
    info !== null &&
    info !== undefined &&
    !info.error &&
    !info.hasUpdate &&
    info.latestVersion !== null
  );
}

export type InlineUpdateAction =
  | { kind: "update"; label: string; tooltip: string }
  | { kind: "copy"; label: string; tooltip: string; command: string | null; reason: string | null };

const UPDATE_REASON_KEYS: Readonly<Record<ProviderUpdateReasonCode, { key: string; required: readonly string[] }>> = {
  homebrew: { key: "provider.updateReason.homebrew", required: ["name", "path"] },
  external_or_readonly: { key: "provider.updateReason.external_or_readonly", required: ["name", "path"] },
  not_standalone_binary: { key: "provider.updateReason.not_standalone_binary", required: ["name", "path"] },
  not_writable_manual: { key: "provider.updateReason.not_writable_manual", required: ["name", "path"] },
  managed_global: { key: "provider.updateReason.managed_global", required: ["name", "path", "manager"] },
  managed_project: { key: "provider.updateReason.managed_project", required: ["name", "path", "manager"] },
  managed_env: { key: "provider.updateReason.managed_env", required: ["name", "path", "manager"] },
  managed_by: { key: "provider.updateReason.managed_by", required: ["name", "path", "manager"] },
  npm_not_found: { key: "provider.updateReason.npm_not_found", required: ["name", "path"] },
  dir_not_writable_manual: { key: "provider.updateReason.dir_not_writable_manual", required: ["name", "path"] },
  npm_unconfirmed: { key: "provider.updateReason.npm_unconfirmed", required: ["name", "path"] },
  npm_global_not_writable: { key: "provider.updateReason.npm_global_not_writable", required: ["name", "path"] },
  external_tool: { key: "provider.updateReason.external_tool", required: ["name", "path"] },
  project_launcher_script: { key: "provider.updateReason.project_launcher_script", required: ["name", "path"] },
  not_writable_tool: { key: "provider.updateReason.not_writable_tool", required: ["name", "path"] },
  unsupported_path: { key: "provider.updateReason.unsupported_path", required: ["path"] },
};

const UPDATE_ERROR_KEYS: Readonly<Record<ProviderUpdateErrorCode, { key: string; required: readonly string[] }>> = {
  unsupported_platform: { key: "provider.updateError.unsupported_platform", required: ["name", "target"] },
  invalid_version_format: { key: "provider.updateError.invalid_version_format", required: ["url"] },
};

function hasAllParams(params: Record<string, string | number>, required: readonly string[]): boolean {
  return required.every((field) => {
    if (!Object.hasOwn(params, field)) return false;
    const value = params[field];
    return typeof value === "number" || (typeof value === "string" && value.length > 0);
  });
}

/** Translates a structured CLI update refusal reason when all required params are present, falling back to `fallback`. */
export function formatProviderUpdateReason(
  reasonCode: string | null | undefined,
  reasonParams: Readonly<StructuredTextParams> | null | undefined,
  providerName?: string,
  fallback?: string | null,
): string | null {
  if (reasonCode && Object.hasOwn(UPDATE_REASON_KEYS, reasonCode)) {
    const spec = UPDATE_REASON_KEYS[reasonCode as ProviderUpdateReasonCode];
    const merged: Record<string, string | number> = { ...reasonParams };
    if (providerName && !Object.hasOwn(merged, "name")) merged.name = providerName;
    if (hasAllParams(merged, spec.required)) return tr(spec.key, merged);
  }
  const trimmed = fallback?.trim();
  return trimmed || null;
}

/** Translates a structured upstream version check error when known, preserving raw HTTP/network errors verbatim. */
export function formatProviderUpdateError(
  info: Pick<ProviderUpdateInfo, "error" | "errorCode" | "errorParams"> | null | undefined,
  providerName: string,
): string | null {
  if (!info) return null;
  if (info.errorCode && Object.hasOwn(UPDATE_ERROR_KEYS, info.errorCode)) {
    const spec = UPDATE_ERROR_KEYS[info.errorCode];
    const merged: Record<string, string | number> = { name: providerName, ...info.errorParams };
    if (hasAllParams(merged, spec.required)) return tr(spec.key, merged);
  }
  const trimmed = info.error?.trim();
  return trimmed || null;
}

/** Descriptor for the compact inline CLI update icon shown beside a provider's version in Settings › 提供方. */
export function providerInlineUpdateAction(
  info: ProviderUpdateInfo | null | undefined,
  providerName: string,
): InlineUpdateAction | null {
  if (!info || info.error || !info.hasUpdate || !info.latestVersion) return null;
  if (info.canUpdate) {
    return {
      kind: "update",
      label: tr("provider.updateLabel", { name: providerName, version: info.latestVersion }),
      tooltip: tr("provider.updateTooltip", { version: info.latestVersion }),
    };
  }
  const command = info.updateCommand ?? null;
  const resolvedReason = formatProviderUpdateReason(info.reasonCode, info.reasonParams, providerName, info.reason);
  const reason = resolvedReason ? resolvedReason.replace(/[。.]$/, "") : null;
  const parts = [tr("provider.newVersion", { version: info.latestVersion })];
  if (reason) parts.push(reason);
  if (command) parts.push(tr("provider.copyUpdateCommandTooltip", { command }));
  const sep = currentLocale() === "en" ? ". " : "。";
  return {
    kind: "copy",
    label: command
      ? tr("provider.copyUpdateCommandLabel", { name: providerName })
      : tr("provider.viewUpdateNoteLabel", { name: providerName }),
    tooltip: parts.join(sep),
    command,
    reason: resolvedReason,
  };
}

export interface UpdatableProvider {
  provider: ProviderId;
  displayName: string;
  latestVersion: string;
}

/** Enabled providers whose last update check succeeded and reported a newer upstream CLI version. */
export function updatableProviders(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): UpdatableProvider[] {
  const result: UpdatableProvider[] = [];
  for (const snapshot of enabledProviders(snapshots, disabledProviders)) {
    const update = snapshot.update;
    const latestVersion = update?.latestVersion?.trim();
    if (!update || update.error || !update.hasUpdate || !latestVersion) continue;
    result.push({
      provider: snapshot.provider,
      displayName: providerDisplayName(snapshot.provider, [snapshot]),
      latestVersion,
    });
  }
  return result;
}

/** Tooltip and accessibility label for the sidebar provider-update button; `null` when nothing is updatable. */
export function providerUpdateButtonLabel(items: readonly UpdatableProvider[]): string | null {
  if (items.length === 0) return null;
  const sep = currentLocale() === "en" ? ", " : "、";
  const list = items.map((item) => `${item.displayName} ${item.latestVersion}`).join(sep);
  return tr("provider.sidebarUpdateTooltip", { list });
}
