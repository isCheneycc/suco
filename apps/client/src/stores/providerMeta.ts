// Provider self-description and capability lookups from `ProviderSnapshot[]`. Pure (no NSH imports) so node:test
// covers it; components pass `providers()` so unknown or uninstalled historical providers still degrade cleanly.
import type { PermissionMode, ProviderId, ProviderSnapshot, ProviderUpdateInfo } from "@suco/protocol";

export type ProviderCapabilities = ProviderSnapshot["capabilities"];
export type ProviderSkillPrefix = ProviderCapabilities["skillPrefix"];
export type ProviderAccent = ProviderCapabilities["accent"];

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  steer: false,
  planMode: false,
  contextBreakdown: false,
  promptSuggestions: false,
  ultracode: false,
  skillPrefix: "/",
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
  return providerCapabilities(provider, snapshots).nativeModes?.[mode] ?? null;
}

/** Reads a provider's permission-mode override safely without touching `Object.prototype` keys like `"constructor"`. */
export function providerPermissionOverride(
  modes: Readonly<Record<string, PermissionMode | null | undefined>>,
  provider: ProviderId | null | undefined,
): PermissionMode | null {
  if (!provider || !Object.hasOwn(modes, provider)) return null;
  return modes[provider] ?? null;
}

const DEFAULT_MCP_UNSUPPORTED_HINT = "当前 Provider 暂不支持实时查询 MCP 状态";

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
    const hint = caps.mcpStatusHint?.trim();
    return { state: "unsupported", hint: hint || DEFAULT_MCP_UNSUPPORTED_HINT };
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

/** Descriptor for the compact inline CLI update icon shown beside a provider's version in Settings › 提供方. */
export function providerInlineUpdateAction(
  info: ProviderUpdateInfo | null | undefined,
  providerName: string,
): InlineUpdateAction | null {
  if (!info || info.error || !info.hasUpdate || !info.latestVersion) return null;
  if (info.canUpdate) {
    return {
      kind: "update",
      label: `更新 ${providerName} 至 ${info.latestVersion}`,
      tooltip: `有新版本 ${info.latestVersion}，点击更新`,
    };
  }
  const command = info.updateCommand ?? null;
  const reason = info.reason?.trim() ? info.reason.trim().replace(/。+$/, "") : null;
  const parts = [`有新版本 ${info.latestVersion}`];
  if (reason) parts.push(reason);
  if (command) parts.push(`点击复制更新命令：${command}`);
  return {
    kind: "copy",
    label: command ? `复制 ${providerName} 更新命令` : `查看 ${providerName} 更新说明`,
    tooltip: parts.join("。"),
    command,
    reason: info.reason ?? null,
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
  const list = items.map((item) => `${item.displayName} ${item.latestVersion}`).join("、");
  return `发现 ${list}，点击前往更新`;
}
